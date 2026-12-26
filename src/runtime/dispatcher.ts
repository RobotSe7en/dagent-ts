import type { ExecutionEnvironment } from "../environment/index.js";
import {
	aggregateErrors,
	DagentError,
	type MediaService,
	type RunEvent,
	type ToolCall,
	type ToolResultMessage,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import type { Tool } from "../tools/index.js";

export interface ToolBatchInput {
	readonly toolCalls: readonly ToolCall[];
	readonly toolsSnapshot: ReadonlyMap<string, Tool>;
	readonly env: ExecutionEnvironment;
	readonly signal: AbortSignal;
	readonly media?: MediaService;
	readonly maxConcurrency?: number;
	readonly emit: (event: RunEvent) => Promise<void>;
	readonly turn: number;
	readonly runId: string;
}
async function executeOne(
	call: ToolCall,
	input: ToolBatchInput,
): Promise<ToolResultMessage> {
	const { env, signal, media, turn, runId, emit, toolsSnapshot } = input;
	const start = Date.now();
	const ref = { toolCallId: call.id, toolName: call.name };
	const event = { ...ref, turn, runId };
	let isError = true;
	await emit({ ...event, type: "tool.started", timestamp: start });
	try {
		throwIfAborted(signal);
		const tool = toolsSnapshot.get(call.name);
		if (!tool)
			throw new DagentError("TOOL_NOT_FOUND", `Unknown tool ${call.name}`);
		const output = await tool.execute(tool.parseArgs(call.argumentsJson), {
			env,
			signal,
			media,
			toolCallId: call.id,
		});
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
			durationMs: timestamp - start,
		});
	}
}
export async function executeToolBatch(
	input: ToolBatchInput,
): Promise<ToolResultMessage[]> {
	const { toolCalls, toolsSnapshot, signal, maxConcurrency = 8 } = input;
	if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
		throw new DagentError("INVALID_ARGUMENT", "Invalid tool concurrency");
	const results: ToolResultMessage[] = [];
	let cursor = 0;
	throwIfAborted(signal);
	while (cursor < toolCalls.length) {
		const start = cursor;
		while (
			cursor < toolCalls.length &&
			toolsSnapshot.get(toolCalls[cursor]?.name ?? "")?.parallelSafe
		)
			cursor++;
		if (start === cursor) cursor++;
		const end = cursor;
		let next = start;
		async function worker() {
			while (next < end && !signal.aborted) {
				const index = next++;
				const call = toolCalls[index];
				if (call) results[index] = await executeOne(call, input);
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
	return results;
}
