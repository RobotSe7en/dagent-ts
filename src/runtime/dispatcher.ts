import type { ExecutionEnvironment } from "../environment/index.js";
import {
	type AssistantMessage,
	aggregateErrors,
	DagentError,
	type InterruptRequest,
	type MediaService,
	type PendingBatchState,
	type RunEvent,
	type ToolCall,
	type ToolResultMessage,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import type { Tool, ToolResultOutput, UiChannel } from "../tools/index.js";
import type { ApprovalPolicy, BatchResume } from "./interactions.js";

export interface ToolBatchInput {
	readonly toolCalls: readonly ToolCall[];
	readonly assistantContent?: AssistantMessage["content"];
	readonly toolsSnapshot: ReadonlyMap<string, Tool>;
	readonly env: ExecutionEnvironment;
	readonly signal: AbortSignal;
	readonly media?: MediaService;
	readonly ui?: UiChannel;
	readonly approvalPolicy?: ApprovalPolicy;
	readonly resume?: BatchResume;
	readonly maxConcurrency?: number;
	readonly emit: (event: RunEvent) => Promise<void>;
	readonly turn: number;
	readonly runId: string;
}

export type ToolBatchOutcome =
	| {
			readonly status: "completed";
			readonly results: readonly ToolResultMessage[];
	  }
	| { readonly status: "paused"; readonly pendingBatch: PendingBatchState };

function failure(text: string): ToolResultOutput {
	return { content: [{ type: "text", text }], isError: true };
}

async function executeOne(
	call: ToolCall,
	{ signal, turn, runId, emit }: ToolBatchInput,
	run: () => ToolResultOutput | Promise<ToolResultOutput>,
	synthetic = false,
): Promise<ToolResultMessage> {
	const start = Date.now();
	const ref = { toolCallId: call.id, toolName: call.name };
	const event = { ...ref, turn, runId };
	let isError = true;
	await emit({ ...event, type: "tool.started", timestamp: start });
	try {
		throwIfAborted(signal);
		const output = await run();
		throwIfAborted(signal);
		isError = output.isError ?? false;
		return {
			role: "tool",
			...ref,
			content: output.content,
			isError,
			...(output.cursor !== undefined ? { cursor: output.cursor } : {}),
		};
	} catch (error) {
		const { message } = toDagentError(error, "TOOL_EXECUTION");
		return {
			role: "tool",
			...ref,
			isError: true,
			content: [{ type: "text", text: message }],
		};
	} finally {
		const timestamp = Date.now();
		await emit({
			...event,
			type: "tool.completed",
			timestamp,
			isError,
			durationMs: synthetic ? 0 : timestamp - start,
		});
	}
}

async function restoreResults(input: ToolBatchInput, resume: BatchResume) {
	const results: ToolResultMessage[] = [];
	const completed = new Map(
		resume.batch.completedResults.map((result) => [result.toolCallId, result]),
	);
	// Resolve even later slots now, so another pause cannot lose a denial or answer.
	for (const [index, call] of input.toolCalls.entries()) {
		const previous = completed.get(call.id);
		const decision = resume.decisions.get(call.id);
		if (previous) results[index] = previous;
		else if (decision?.kind === "approval" && !decision.approved)
			results[index] = await executeOne(
				call,
				input,
				() =>
					failure(
						decision.reason
							? `Approval denied: ${decision.reason}`
							: "Approval denied",
					),
				true,
			);
		else if (decision?.kind === "ui")
			results[index] = await executeOne(
				call,
				input,
				() => decision.spec.formatAnswer(decision.prompt, decision.answer),
				true,
			);
	}
	return results;
}

type PreparedCall = { tool: Tool; args: unknown } | { error: unknown };

function prepareCall(tool: Tool | undefined, call: ToolCall): PreparedCall {
	if (!tool)
		return {
			error: new DagentError("TOOL_NOT_FOUND", `Unknown tool ${call.name}`),
		};
	try {
		return { tool, args: tool.parseArgs(call.argumentsJson) };
	} catch (error) {
		return { error };
	}
}

async function scanApprovals(
	input: ToolBatchInput,
	results: readonly ToolResultMessage[],
) {
	const {
		toolCalls,
		toolsSnapshot,
		approvalPolicy,
		signal,
		runId,
		turn,
		resume,
	} = input;
	const prepared: PreparedCall[] = [];
	const interrupts: InterruptRequest[] = [];
	for (const [index, call] of toolCalls.entries()) {
		if (results[index]) continue;
		throwIfAborted(signal);
		const entry = prepareCall(toolsSnapshot.get(call.name), call);
		prepared[index] = entry;
		if ("error" in entry) continue;
		const decision = resume?.decisions.get(call.id);
		if (decision?.kind === "approval" && decision.approved) continue;
		const { tool, args } = entry;
		const required =
			typeof tool.needsApproval === "function"
				? tool.needsApproval(args)
				: tool.needsApproval;
		const policy = await approvalPolicy?.evaluate({
			tool,
			input: args,
			toolCall: call,
			runId,
			turn,
			signal,
		});
		throwIfAborted(signal);
		const request =
			typeof policy === "object" && policy?.requiresApproval
				? policy
				: undefined;
		if (required || policy === true || request) {
			interrupts.push({
				kind: "approval",
				approval: {
					id: crypto.randomUUID(),
					toolCallId: call.id,
					toolName: call.name,
					argumentsJson: call.argumentsJson,
					...(request?.reason !== undefined ? { reason: request.reason } : {}),
				},
			});
		}
	}
	return { prepared, interrupts };
}

export async function executeToolBatch(
	input: ToolBatchInput,
): Promise<ToolBatchOutcome> {
	const {
		toolCalls,
		toolsSnapshot,
		signal,
		maxConcurrency = 8,
		env,
		media,
		ui,
		resume,
	} = input;
	if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
		throw new DagentError("INVALID_ARGUMENT", "Invalid tool concurrency");
	if (
		toolCalls.some((call) => !call.id) ||
		new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length
	)
		throw new DagentError(
			"INVALID_ARGUMENT",
			"Expected unique, nonempty tool call IDs",
		);
	throwIfAborted(signal);
	const results: ToolResultMessage[] = resume
		? await restoreResults(input, resume)
		: [];
	const { prepared, interrupts } = await scanApprovals(input, results);
	function pause(
		pendingInterrupts: readonly InterruptRequest[],
	): ToolBatchOutcome {
		return {
			status: "paused",
			pendingBatch: {
				turn: input.turn,
				assistantMessage: {
					role: "assistant",
					content: input.assistantContent ?? [],
					toolCalls,
				},
				completedResults: results.filter(Boolean),
				pendingInterrupts,
			},
		};
	}
	throwIfAborted(signal);
	if (interrupts.length) return pause(interrupts);

	// A headless question is an exclusive barrier, even for a custom UI spec.
	function parallel(index: number) {
		const tool = toolsSnapshot.get(toolCalls[index]?.name ?? "");
		return tool?.parallelSafe && (ui !== undefined || !tool.uiSpec);
	}
	let cursor = 0;
	while (cursor < toolCalls.length) {
		const start = cursor;
		const entry = prepared[start];
		const call = toolCalls[start];
		if (!ui && call && entry && "tool" in entry && entry.tool.uiSpec) {
			const prompt = entry.tool.uiSpec.buildPrompt({
				input: entry.args,
				id: crypto.randomUUID(),
			});
			return pause([
				{ kind: "ui", toolCallId: call.id, toolName: call.name, prompt },
			]);
		}
		while (cursor < toolCalls.length && parallel(cursor)) cursor++;
		if (start === cursor) cursor++;
		const end = cursor;
		let next = start;
		async function worker() {
			while (next < end && !signal.aborted) {
				const index = next++;
				const call = toolCalls[index];
				const job = prepared[index];
				if (!call || !job) continue;
				results[index] = await executeOne(call, input, () => {
					if ("error" in job) throw job.error;
					return job.tool.execute(job.args, {
						env,
						signal,
						media,
						ui,
						toolCallId: call.id,
					});
				});
			}
		}
		const workers = Array.from(
			{ length: Math.min(maxConcurrency, end - start) },
			worker,
		);
		const settled = await Promise.allSettled(workers);
		throwIfAborted(signal);
		const failure = aggregateErrors(
			settled.filter((s) => s.status === "rejected").map((s) => s.reason),
			"Tool batch failed",
			"TOOL_EXECUTION",
		);
		if (failure) throw failure;
	}
	return { status: "completed", results };
}
