import { assembleSystemPrompt } from "../context/index.js";
import {
	aggregateErrors,
	type ConversationState,
	DagentError,
	type InterruptResolution,
	MAX_CHECKPOINT_MEDIA_BYTES,
	parseConversationState,
	parseRunCheckpoint,
	type RunCheckpoint,
	type RunEvent,
	type RunOutcome,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import {
	type Tool,
	type ToolProvider,
	ToolRegistry,
	type UiChannel,
} from "../tools/index.js";
import { AsyncChannel } from "./channel.js";
import {
	type AgentLoop,
	type LoopContext,
	type LoopServices,
	runLoop,
} from "./context.js";
import { prepareResume } from "./interactions.js";
import { ReactLoop } from "./react-loop.js";
import { SteeringQueue, type UserInput, userMessage } from "./steering.js";

export interface RunnerConfig extends LoopServices {
	readonly tools?: ToolRegistry | readonly Tool[];
	readonly toolProviders?: readonly ToolProvider[];
	readonly systemPrompt?: string;
	readonly useDefaultSystemPrompt?: boolean;
	readonly loop?: AgentLoop;
	readonly ui?: UiChannel;
	readonly maxTurns?: number;
	readonly maxSteeringQueueSize?: number;
	readonly eventChannelCapacity?: number;
}
export interface RunInput {
	readonly prompt?: UserInput;
	readonly conversation?: ConversationState;
	readonly checkpoint?: RunCheckpoint;
	readonly resolutions?: readonly InterruptResolution[];
	readonly ui?: UiChannel;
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
	/** Queue input for this active run. Undrained steering is not part of a checkpoint. */
	readonly steer: (message: UserInput) => void;
	readonly abort: (reason?: string) => void;
}

function initialState(input: RunInput, runId: string, maxTurns: number) {
	if (!Number.isSafeInteger(maxTurns) || maxTurns < 1)
		throw new DagentError("INVALID_ARGUMENT", "Invalid maxTurns");
	const checkpoint =
		input.checkpoint === undefined
			? undefined
			: parseRunCheckpoint(input.checkpoint);
	if (
		(input.runId !== undefined && input.runId !== runId) ||
		(checkpoint && runId !== checkpoint.runId)
	)
		throw new DagentError("INVALID_ARGUMENT", "Invalid or mismatched run ID");
	if (
		checkpoint &&
		(input.conversation !== undefined ||
			checkpoint.turn > maxTurns ||
			(checkpoint.pendingBatch && input.prompt !== undefined))
	)
		throw new DagentError("INVALID_ARGUMENT", "Incompatible checkpoint input");

	const baseline =
		checkpoint?.conversation ??
		(input.conversation === undefined
			? { messages: [] }
			: parseConversationState(input.conversation));
	const { prompt } = input;
	let conversation = baseline;
	if (prompt && (typeof prompt === "string" ? prompt.trim() : prompt.length))
		conversation = {
			...baseline,
			messages: [...baseline.messages, userMessage(prompt)],
		};
	if (!conversation.messages.length && !checkpoint?.pendingBatch)
		throw new DagentError(
			"INVALID_ARGUMENT",
			"A prompt or existing messages are required",
		);
	return { checkpoint, baseline, conversation };
}

export class Runner {
	private readonly config: RunnerConfig;
	private readonly registry: ToolRegistry;
	private readonly activeRuns = new Set<Promise<void>>();
	private readonly shutdown = new AbortController();
	private closed = false;
	private closing?: Promise<void>;
	constructor(config: RunnerConfig) {
		for (const key of [
			"maxTurns",
			"maxToolConcurrency",
			"maxToolResultChars",
			"maxCheckpointMediaBytes",
			"maxSteeringQueueSize",
			"eventChannelCapacity",
		] as const) {
			const value = config[key];
			if (
				value !== undefined &&
				(!Number.isSafeInteger(value) ||
					value < 1 ||
					(key === "maxToolResultChars" && value < 128) ||
					(key === "maxCheckpointMediaBytes" &&
						value > MAX_CHECKPOINT_MEDIA_BYTES))
			)
				throw new DagentError("INVALID_ARGUMENT", `Invalid ${key}`);
		}
		this.config = config;
		this.registry =
			config.tools instanceof ToolRegistry ? config.tools : new ToolRegistry();
		if (config.tools && !(config.tools instanceof ToolRegistry))
			this.registry.registerMany(config.tools);
		for (const provider of config.toolProviders ?? [])
			this.registry.registerProvider(provider);
	}
	run(input: RunInput = {}): RunHandle {
		const requestedId = input.runId ?? input.checkpoint?.runId;
		const runId =
			typeof requestedId === "string" && requestedId.trim()
				? requestedId
				: crypto.randomUUID();
		if (this.closed) {
			const events = new AsyncChannel<RunEvent>();
			events.close();
			const result = Promise.reject<RunOutcome>(
				new DagentError("INVALID_STATE", "Runner closed"),
			);
			void result.catch(() => undefined);
			return {
				events,
				result,
				runId,
				abort: () => undefined,
				steer() {
					throw new DagentError("INVALID_STATE", "Runner closed");
				},
			};
		}
		const controller = new AbortController();
		const abort = (reason?: string) => controller.abort(reason);
		const signal = AbortSignal.any([
			controller.signal,
			this.shutdown.signal,
			...(input.signal ? [input.signal] : []),
		]);
		const steering = new SteeringQueue(
			signal,
			this.config.maxSteeringQueueSize,
		);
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
				const maxTurns = input.maxTurns ?? this.config.maxTurns ?? 20;
				const state = initialState(input, runId, maxTurns);
				const loop = this.config.loop ?? new ReactLoop();
				const allowed = input.allowedTools
					? new Set(input.allowedTools)
					: undefined;
				await this.registry.ensureProvidersLoaded();
				if (this.closed)
					throw new DagentError("INVALID_STATE", "Runner closed");
				throwIfAborted(signal);
				const toolsSnapshot = this.registry.snapshot(allowed);
				const resume = prepareResume(
					state.checkpoint?.pendingBatch,
					input.resolutions,
					toolsSnapshot,
				);
				const definitions = this.registry.listDefinitions(allowed);
				const blobs = state.checkpoint?.mediaBlobs;
				if (blobs?.length) {
					if (!this.config.media?.importBlobs)
						throw new DagentError(
							"MEDIA_ERROR",
							"Media import required to resume checkpoint",
						);
					await this.config.media.importBlobs(blobs);
					throwIfAborted(signal);
				}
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
						...state,
						resume,
						steering,
						maxTurns,
						ui: input.ui ?? this.config.ui,
						toolsSnapshot,
						definitions,
						systemPrompt,
						emit,
					},
					loop,
				);
				const base = { runId, timestamp: Date.now() };
				switch (outcome.status) {
					case "paused":
						events.closeWith({ ...base, type: "run.paused", outcome }, [
							...pending,
							{
								...base,
								type: "interrupt.requested",
								turn: outcome.checkpoint.turn,
								interrupts: outcome.interrupts,
							},
						]);
						break;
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
				steering.close();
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
		return {
			runId,
			result,
			events,
			abort,
			steer: (message) => steering.enqueue(message),
		};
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
