import { type Compactor, prepareContext } from "../context/index.js";
import type { ExecutionEnvironment } from "../environment/index.js";
import {
	type AssistantMessage,
	addTokenUsage,
	type ConversationState,
	DagentError,
	EMPTY_TOKEN_USAGE,
	type MediaService,
	type Message,
	type PendingBatchState,
	type RunCheckpoint,
	type RunEvent,
	type RunOutcome,
	type TokenUsage,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import {
	collectModelResponse,
	type ModelProvider,
	type ToolDefinition,
} from "../provider/index.js";
import type { Tool, UiChannel } from "../tools/index.js";
import { executeToolBatch, type ToolBatchOutcome } from "./dispatcher.js";
import type { ApprovalPolicy, BatchResume } from "./interactions.js";
import { type PersistenceSink, SerialPersistence } from "./persistence.js";
import type { SteeringQueue } from "./steering.js";

export type LoopOutcome =
	| { readonly status: "completed"; readonly text: string }
	| { readonly status: "paused"; readonly pendingBatch: PendingBatchState };
export interface LoopContext {
	readonly runId: string;
	readonly signal: AbortSignal;
	conversation: ConversationState;
	readonly usage: TokenUsage;
	readonly turns: number;
	readonly maxTurns: number;
	readonly pendingBatch?: PendingBatchState;
	resumePendingBatch(): Promise<ToolBatchOutcome>;
	drainSteering(options?: { closeIfEmpty?: boolean }): Promise<number>;
	commitTurn(): Promise<void>;
	callModel(): Promise<AssistantMessage>;
	executeToolCalls(
		assistantMessage: AssistantMessage,
	): Promise<ToolBatchOutcome>;
	emit(event: RunEvent): Promise<void>;
}
export interface AgentLoop {
	run(ctx: LoopContext): Promise<LoopOutcome>;
}
export interface LoopServices {
	readonly provider: ModelProvider;
	readonly env: ExecutionEnvironment;
	readonly compactor?: Compactor;
	readonly media?: MediaService;
	readonly maxToolResultChars?: number;
	readonly maxCheckpointMediaBytes?: number;
	readonly maxToolConcurrency?: number;
	readonly persistence?: PersistenceSink;
	readonly approvalPolicy?: ApprovalPolicy;
}
interface Session {
	runId: string;
	signal: AbortSignal;
	baseline: ConversationState;
	conversation: ConversationState;
	checkpoint?: RunCheckpoint;
	resume?: BatchResume;
	steering: SteeringQueue;
	ui?: UiChannel;
	maxTurns: number;
	systemPrompt: string;
	toolsSnapshot: ReadonlyMap<string, Tool>;
	definitions: readonly ToolDefinition[];
	emit: LoopContext["emit"];
}

export async function runLoop(
	config: LoopServices,
	session: Session,
	loop: AgentLoop,
): Promise<RunOutcome> {
	const {
		signal,
		runId,
		conversation,
		systemPrompt,
		toolsSnapshot,
		definitions: tools,
		emit,
		steering,
		maxTurns,
		checkpoint,
	} = session;
	const { provider, media, compactor, env } = config;
	const countTokens = compactor && provider.countTokens?.bind(provider);
	let turns = checkpoint?.turn ?? 0;
	let usage = checkpoint?.usage ?? EMPTY_TOKEN_USAGE;
	let resume = session.resume;
	let pendingBatch = resume?.batch;
	const persistence =
		config.persistence &&
		new SerialPersistence(config.persistence, session.baseline, !!resume);

	function snapshot(pendingBatch?: PendingBatchState): RunCheckpoint {
		return {
			schemaVersion: 1,
			runId,
			turn: turns,
			conversation: ctx.conversation,
			usage,
			...(pendingBatch && { pendingBatch }),
		};
	}
	async function withMedia(snapshot: RunCheckpoint): Promise<RunCheckpoint> {
		if (!media?.exportBlobs) return snapshot;
		const ids = new Set<string>();
		function collect(messages: readonly Message[]) {
			for (const message of messages) {
				if (message.role === "assistant") continue;
				for (const part of message.content)
					if (part.type === "image") ids.add(part.mediaId);
			}
		}
		collect(snapshot.conversation.messages);
		if (snapshot.pendingBatch) collect(snapshot.pendingBatch.completedResults);
		if (!ids.size) return snapshot;
		const mediaBlobs = await media.exportBlobs(
			[...ids],
			config.maxCheckpointMediaBytes,
		);
		throwIfAborted(signal);
		return { ...snapshot, mediaBlobs };
	}
	function assertNoPendingBatch() {
		if (pendingBatch)
			throw new DagentError(
				"INVALID_STATE",
				"Pending batch must be resumed first",
			);
	}
	async function dispatch(message: AssistantMessage, pending?: BatchResume) {
		if (!pending) assertNoPendingBatch();
		const result = await executeToolBatch({
			toolCalls: message.toolCalls ?? [],
			assistantContent: message.content,
			toolsSnapshot,
			env,
			signal,
			media,
			ui: session.ui,
			approvalPolicy: config.approvalPolicy,
			resume: pending,
			maxConcurrency: config.maxToolConcurrency,
			emit,
			turn: turns,
			runId,
		});
		pendingBatch = result.status === "paused" ? result.pendingBatch : undefined;
		return result;
	}
	const ctx: LoopContext = {
		runId,
		signal,
		conversation,
		maxTurns,
		async emit(event) {
			throwIfAborted(signal);
			if (event.type.startsWith("run."))
				throw new DagentError(
					"INVALID_STATE",
					"Run events are owned by the runner",
				);
			await emit(event);
		},
		get usage() {
			return usage;
		},
		get turns() {
			return turns;
		},
		get pendingBatch() {
			return pendingBatch;
		},
		async resumePendingBatch() {
			if (!resume) throw new DagentError("INVALID_STATE", "No pending batch");
			const pending = resume;
			resume = undefined;
			return dispatch(pending.batch.assistantMessage, pending);
		},
		executeToolCalls(message) {
			return dispatch(message);
		},
		async drainSteering({ closeIfEmpty = false } = {}) {
			throwIfAborted(signal);
			const messages = closeIfEmpty
				? steering.drainAndCloseIfEmpty()
				: steering.drain();
			if (!messages.length) return 0;
			ctx.conversation = {
				...ctx.conversation,
				messages: [...ctx.conversation.messages, ...messages],
			};
			await emit({
				type: "steering.drained",
				count: messages.length,
				runId,
				turn: turns,
				timestamp: Date.now(),
			});
			return messages.length;
		},
		async commitTurn() {
			throwIfAborted(signal);
			assertNoPendingBatch();
			await persistence?.commit(
				snapshot(),
				signal,
				media?.exportBlobs ? withMedia : undefined,
			);
		},
		async callModel() {
			throwIfAborted(signal);
			assertNoPendingBatch();
			if (turns >= maxTurns)
				throw new DagentError("INVALID_STATE", "Maximum turns exceeded", {
					details: { maxTurns, turns },
				});
			const turn = turns + 1;
			let finishReason = "error";
			let turnUsage: TokenUsage | undefined;
			await emit({ type: "turn.started", runId, turn, timestamp: Date.now() });
			turns = turn;
			try {
				throwIfAborted(signal);
				const prev = ctx.conversation;
				const prepared = await prepareContext({
					systemPrompt,
					conversation: prev,
					tools,
					compactor,
					signal,
					usage,
					maxToolResultChars: config.maxToolResultChars,
					storeArtifact: (name, content, options) =>
						env.storeArtifact(name, content, options),
					...(countTokens && {
						tokenCounter: ({ conversation, systemPrompt, tools, signal }) =>
							countTokens({
								...conversation,
								systemPrompt,
								tools,
								signal,
								media,
							}),
					}),
				});
				ctx.conversation = prepared.conversation;
				if (prepared.compactedMessageCount > 0) {
					const removed = Math.max(
						0,
						prev.messages.length - prepared.conversation.messages.length,
					);
					persistence?.recordCompaction(
						prepared.compactedMessageCount,
						removed,
					);
					await emit({
						type: "context.compacted",
						runId,
						turn,
						timestamp: Date.now(),
						compactedMessageCount: prepared.compactedMessageCount,
					});
				} else if (prepared.conversation !== prev) {
					persistence?.markCheckpointNeeded();
				}
				throwIfAborted(signal);
				const stream = provider.stream({
					...ctx.conversation,
					systemPrompt,
					tools,
					media,
					signal,
				});
				const model = await collectModelResponse(stream, async (event) => {
					throwIfAborted(signal);
					if (event.type === "usage") {
						usage = addTokenUsage(usage, event.usage);
						persistence?.recordUsage(event.usage);
						turnUsage = addTokenUsage(
							turnUsage ?? EMPTY_TOKEN_USAGE,
							event.usage,
						);
					} else if (
						event.type === "text_delta" ||
						(event.type === "reasoning_delta" && event.delta.length > 0)
					) {
						await emit({
							type:
								event.type === "text_delta"
									? "model.delta"
									: "model.reasoning_delta",
							runId,
							turn,
							timestamp: Date.now(),
							delta: event.delta,
						});
						throwIfAborted(signal);
					}
				});
				throwIfAborted(signal);
				finishReason = model.finishReason;
				return {
					role: "assistant",
					content: model.content,
					...(model.toolCalls.length ? { toolCalls: model.toolCalls } : {}),
				};
			} catch (cause) {
				if (signal.aborted || toDagentError(cause).code === "ABORTED")
					finishReason = "aborted";
				throw cause;
			} finally {
				await emit({
					type: "turn.completed",
					runId,
					turn,
					timestamp: Date.now(),
					finishReason,
					usage: turnUsage,
				});
			}
		},
	};
	try {
		const result = await loop.run(ctx);
		steering.close();
		throwIfAborted(signal);
		if (result.status === "paused") {
			const checkpoint = await withMedia(snapshot(result.pendingBatch));
			throwIfAborted(signal);
			await persistence?.commit(checkpoint, signal);
			return {
				status: "paused",
				runId,
				checkpoint,
				interrupts: result.pendingBatch.pendingInterrupts,
			};
		}
		await ctx.commitTurn();
		return { ...result, runId, conversation: ctx.conversation, usage, turns };
	} catch (cause) {
		steering.close();
		let error = toDagentError(cause);
		try {
			await persistence?.settled;
		} catch (commitError) {
			error = toDagentError(commitError);
		}
		const base = {
			runId,
			conversation: persistence?.committedConversation ?? ctx.conversation,
			usage,
			turns,
		};
		if (
			error.code !== "PERSISTENCE_ERROR" &&
			(signal.aborted || error.code === "ABORTED")
		)
			return {
				...base,
				status: "aborted",
				reason:
					typeof signal.reason === "string" ? signal.reason : error.message,
			};
		return { ...base, status: "failed", error };
	}
}
