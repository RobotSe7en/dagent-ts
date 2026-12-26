import {
	DagentError,
	type TokenUsage,
	type ToolCall,
	throwIfAborted,
} from "../protocol/index.js";
import {
	collectModelResponse,
	type ModelProvider,
	type ModelRequest,
	type ModelStreamEvent,
} from "../provider/index.js";

export interface MockTurn {
	readonly text?: string;
	readonly reasoning?: string;
	readonly toolCalls?: readonly ToolCall[];
	readonly usage?: TokenUsage;
	readonly finishReason?: string;
	readonly events?: readonly ModelStreamEvent[];
	readonly error?: Error;
	readonly errorAfter?: Error;
}
export function createMockProvider(
	turns: readonly MockTurn[],
): ModelProvider & { readonly requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	return {
		name: "mock",
		requests,
		async *stream(request) {
			const turn = turns[requests.length];
			requests.push(request);
			throwIfAborted(request.signal);
			if (!turn)
				throw new DagentError("PROVIDER_STREAM", "No mock turn remaining");
			if (turn.error) throw turn.error;
			const events = [...(turn.events ?? [])];
			if (turn.reasoning)
				events.push({ type: "reasoning_delta", delta: turn.reasoning });
			if (turn.text) events.push({ type: "text_delta", delta: turn.text });
			turn.toolCalls?.forEach((call, index) => {
				events.push({
					type: "tool_call_delta",
					index,
					id: call.id,
					name: call.name,
					argumentsDelta: call.argumentsJson,
				});
			});
			if (turn.usage) events.push({ type: "usage", usage: turn.usage });
			for (const event of events) {
				throwIfAborted(request.signal);
				yield event;
			}
			throwIfAborted(request.signal);
			if (turn.errorAfter) throw turn.errorAfter;
			if (!events.some((e) => e.type === "done"))
				yield {
					type: "done",
					finishReason:
						turn.finishReason ??
						(turn.toolCalls?.length ? "tool_calls" : "stop"),
				};
		},
		complete(request) {
			return collectModelResponse(this.stream(request));
		},
	};
}
