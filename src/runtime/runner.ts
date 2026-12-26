import {
	assembleSystemPrompt,
	type Compactor,
	prepareContext,
} from "../context/index.js";
import type { ExecutionEnvironment } from "../environment/index.js";
import {
	addTokenUsage,
	aggregateErrors,
	type ConversationState,
	DagentError,
	EMPTY_TOKEN_USAGE,
	type ImagePart,
	type MediaService,
	parseConversationState,
	type RunEvent,
	type RunOutcome,
	type TextPart,
	type TokenUsage,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import {
	collectModelResponse,
	type ModelProvider,
	type ToolDefinition,
} from "../provider/index.js";
import { type Tool, type ToolProvider, ToolRegistry } from "../tools/index.js";
import { AsyncChannel } from "./channel.js";
import type { AgentLoop, LoopContext } from "./context.js";
import { executeToolBatch } from "./dispatcher.js";
import { ReactLoop } from "./react-loop.js";

export interface RunnerConfig {
	readonly provider: ModelProvider;
	readonly env: ExecutionEnvironment;
	readonly tools?: ToolRegistry | readonly Tool[];
	readonly toolProviders?: readonly ToolProvider[];
	readonly systemPrompt?: string;
	readonly useDefaultSystemPrompt?: boolean;
	readonly loop?: AgentLoop;
	readonly compactor?: Compactor;
	readonly media?: MediaService;
	readonly maxTurns?: number;
	readonly maxToolConcurrency?: number;
	readonly eventChannelCapacity?: number;
}
export interface RunInput {
	readonly prompt?: string | readonly (TextPart | ImagePart)[];
	readonly conversation?: ConversationState;
	readonly allowedTools?: readonly string[];
	readonly systemPrompt?: string;
	readonly maxTurns?: number;
	readonly signal?: AbortSignal;
	readonly runId?: string;
}
export interface RunHandle {
	readonly runId: string;
	readonly events: AsyncIterable<RunEvent>;
	readonly result: Promise<RunOutcome>;
	readonly abort: (reason?: string) => void;
}
type Outcome = Exclude<RunOutcome, { status: "paused" }>;

function initialConversation({
	conversation,
	prompt,
}: RunInput): ConversationState {
	const state =
		conversation === undefined
			? { messages: [] }
			: parseConversationState(conversation);
	if (typeof prompt === "string") {
		if (prompt.trim())
			return {
				...state,
				messages: [
					...state.messages,
					{ role: "user", content: [{ type: "text", text: prompt }] },
				],
			};
	} else if (prompt?.length) {
		const addition = parseConversationState({
			messages: [{ role: "user", content: prompt }],
		});
		return { ...state, messages: [...state.messages, ...addition.messages] };
	}
	if (!state.messages.length)
		throw new DagentError(
			"INVALID_ARGUMENT",
			"A prompt or existing messages are required",
		);
	return state;
}
interface Session {
	runId: string;
	signal: AbortSignal;
	conversation: ConversationState;
	systemPrompt: string;
	toolsSnapshot: ReadonlyMap<string, Tool>;
	definitions: readonly ToolDefinition[];
	emit: LoopContext["emit"];
}
async function runLoop(
	config: RunnerConfig,
	session: Session,
	loop: AgentLoop,
): Promise<Outcome> {
	const {
		signal,
		runId,
		conversation,
		systemPrompt,
		toolsSnapshot,
		definitions: tools,
		emit,
	} = session;
	const { provider, media, compactor, env } = config;
	let turns = 0;
	let usage = EMPTY_TOKEN_USAGE;
	const ctx: LoopContext = {
		runId,
		signal,
		conversation,
		async emit(event) {
			// Custom loops cannot enqueue more completions after cancellation.
			throwIfAborted(signal);
			await emit(event);
		},
		get usage() {
			return usage;
		},
		executeToolCalls(message) {
			return executeToolBatch({
				toolCalls: message.toolCalls ?? [],
				toolsSnapshot,
				env,
				signal,
				media,
				maxConcurrency: config.maxToolConcurrency,
				emit,
				turn: turns,
				runId,
			});
		},
		async callModel() {
			throwIfAborted(signal);
			const turn = turns + 1;
			let finishReason = "error";
			let turnUsage: TokenUsage | undefined;
			await emit({ type: "turn.started", runId, turn, timestamp: Date.now() });
			turns = turn;
			try {
				throwIfAborted(signal);
				const prepared = await prepareContext({
					systemPrompt,
					conversation: ctx.conversation,
					tools,
					compactor,
					signal,
					usage,
				});
				ctx.conversation = prepared.conversation;
				if (prepared.compactedMessageCount > 0)
					await emit({
						type: "context.compacted",
						runId,
						turn,
						timestamp: Date.now(),
						compactedMessageCount: prepared.compactedMessageCount,
					});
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
						turnUsage = addTokenUsage(
							turnUsage ?? EMPTY_TOKEN_USAGE,
							event.usage,
						);
					} else if (
						event.type === "text_delta" ||
						event.type === "reasoning_delta"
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
		throwIfAborted(signal);
		return { ...result, runId, conversation: ctx.conversation, usage, turns };
	} catch (cause) {
		const error = toDagentError(cause);
		const base = { runId, conversation: ctx.conversation, usage, turns };
		if (signal.aborted || error.code === "ABORTED")
			return {
				...base,
				status: "aborted",
				reason:
					typeof signal.reason === "string" ? signal.reason : error.message,
			};
		return { ...base, status: "failed", error };
	}
}

export class Runner {
	private readonly config: RunnerConfig;
	private readonly registry: ToolRegistry;
	private readonly activeRuns = new Set<Promise<void>>();
	private readonly shutdown = new AbortController();
	private closed = false;
	private closing?: Promise<void>;
	constructor(config: RunnerConfig) {
		this.config = config;
		this.registry =
			config.tools instanceof ToolRegistry ? config.tools : new ToolRegistry();
		if (config.tools && !(config.tools instanceof ToolRegistry))
			this.registry.registerMany(config.tools);
		for (const provider of config.toolProviders ?? [])
			this.registry.registerProvider(provider);
	}
	run(input: RunInput = {}): RunHandle {
		const runId = input.runId ?? crypto.randomUUID();
		if (this.closed) {
			const events = new AsyncChannel<RunEvent>();
			events.close();
			const result = Promise.reject<RunOutcome>(
				new DagentError("INVALID_STATE", "Runner closed"),
			);
			void result.catch(() => undefined);
			return { events, result, runId, abort: () => undefined };
		}
		const controller = new AbortController();
		const abort = (reason?: string) => controller.abort(reason);
		const signal = AbortSignal.any([
			controller.signal,
			this.shutdown.signal,
			...(input.signal ? [input.signal] : []),
		]);
		const events = new AsyncChannel<RunEvent>(
			this.config.eventChannelCapacity,
			abort,
		);
		const pending: Extract<
			RunEvent,
			{ type: "turn.completed" | "tool.completed" }
		>[] = [];
		const emit: LoopContext["emit"] = async (event) => {
			if (await events.send(event, signal)) return;
			// A failed start throws before entering its operation's try/finally.
			// Only operations already in flight can contribute a pending completion.
			if (event.type === "turn.completed" || event.type === "tool.completed") {
				if (signal.aborted && !events.isClosed) pending.push(event);
				return;
			}
			throwIfAborted(signal);
		};
		const result = Promise.resolve().then(async () => {
			try {
				throwIfAborted(input.signal);
				const conversation = initialConversation(input);
				const loop =
					this.config.loop ??
					new ReactLoop(input.maxTurns ?? this.config.maxTurns);
				const allowed = input.allowedTools
					? new Set(input.allowedTools)
					: undefined;
				await this.registry.ensureProvidersLoaded();
				if (this.closed)
					throw new DagentError("INVALID_STATE", "Runner closed");
				throwIfAborted(signal);
				const toolsSnapshot = this.registry.snapshot(allowed);
				const definitions = this.registry.listDefinitions(allowed);
				const systemPrompt = assembleSystemPrompt({
					basePrompt: input.systemPrompt ?? this.config.systemPrompt,
					useDefaultBase: this.config.useDefaultSystemPrompt,
				});
				await emit({
					type: "run.started",
					runId,
					timestamp: Date.now(),
				});
				const outcome = await runLoop(
					this.config,
					{
						runId,
						signal,
						conversation,
						toolsSnapshot,
						definitions,
						systemPrompt,
						emit,
					},
					loop,
				);
				const base = { runId, timestamp: Date.now() };
				switch (outcome.status) {
					case "completed":
						events.closeWith(
							{ ...base, type: "run.completed", outcome },
							pending,
						);
						break;
					case "aborted":
						events.closeWith(
							{ ...base, type: "run.aborted", outcome },
							pending,
						);
						break;
					case "failed":
						events.closeWith({ ...base, type: "run.failed", outcome }, pending);
						break;
				}
				return outcome;
			} catch (error) {
				events.close();
				throw toDagentError(error);
			}
		});
		void result.catch(() => undefined);
		const task: Promise<void> = result
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => {
				this.activeRuns.delete(task);
			});
		this.activeRuns.add(task);
		return { runId, result, events, abort };
	}
	close() {
		this.closed = true;
		this.closing ??= Promise.resolve().then(async () => {
			this.shutdown.abort("Runner closed");
			await Promise.allSettled([...this.activeRuns]);
			const errors: unknown[] = [];
			try {
				await this.registry.dispose();
			} catch (error) {
				errors.push(error);
			}
			try {
				await this.config.env.dispose?.();
			} catch (error) {
				errors.push(error);
			}
			const failure = aggregateErrors(errors, "Runner cleanup failed");
			if (failure) throw failure;
		});
		return this.closing;
	}
	[Symbol.asyncDispose]() {
		return this.close();
	}
}
export function createRunner(config: RunnerConfig) {
	return new Runner(config);
}
