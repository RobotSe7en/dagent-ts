import type {
	MediaService,
	Message,
	ReasoningBlock,
	TextPart,
	TokenUsage,
	ToolCall,
} from "../protocol/index.js";
import {
	addTokenUsage,
	DagentError,
	EMPTY_TOKEN_USAGE,
} from "../protocol/index.js";
export interface ModelRequest {
	readonly systemPrompt?: string;
	readonly messages: readonly Message[];
	readonly summary?: string;
	readonly tools?: readonly ToolDefinition[];
	readonly media?: MediaService;
	readonly maxOutputTokens?: number;
	readonly temperature?: number;
	readonly extraBody?: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}
export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly parameters: Readonly<Record<string, unknown>>;
}
export type ModelStreamEvent =
	| { readonly type: "text_delta"; readonly delta: string }
	| {
			readonly type: "reasoning_delta";
			readonly delta: string;
			readonly itemId?: string;
			readonly outputIndex?: number;
			readonly encryptedContent?: string;
	  }
	| {
			readonly type: "tool_call_delta";
			readonly index: number;
			readonly id?: string;
			readonly name?: string;
			readonly argumentsDelta?: string;
	  }
	| { readonly type: "usage"; readonly usage: TokenUsage }
	| { readonly type: "done"; readonly finishReason: string };
export interface ModelResponse {
	readonly content: readonly (TextPart | ReasoningBlock)[];
	readonly toolCalls: readonly ToolCall[];
	readonly usage: TokenUsage;
	readonly finishReason: string;
}
export interface ModelProvider {
	readonly name: string;
	stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
	complete(request: ModelRequest): Promise<ModelResponse>;
	countTokens?(request: ModelRequest): Promise<number>;
}

/** Collect an ordered stream, merging fragments by the model's call index. */
export async function collectModelResponse(
	stream: AsyncIterable<ModelStreamEvent>,
	onEvent?: (event: ModelStreamEvent) => Promise<void>,
): Promise<ModelResponse> {
	const content: (TextPart | ReasoningBlock)[] = [];
	const calls = new Map<number, ToolCall>();
	const reasoning = new Map<string | number, number>();
	let usage = EMPTY_TOKEN_USAGE;
	let finishReason: string | undefined;
	for await (const event of stream) {
		await onEvent?.(event);
		switch (event.type) {
			case "done":
				finishReason = event.finishReason;
				break;
			case "usage":
				usage = addTokenUsage(usage, event.usage);
				break;
			case "text_delta": {
				const prev = content.at(-1);
				if (prev?.type === "text")
					content[content.length - 1] = {
						type: "text",
						text: prev.text + event.delta,
					};
				else content.push({ type: "text", text: event.delta });
				break;
			}
			case "reasoning_delta": {
				const { itemId, outputIndex, encryptedContent, delta } = event;
				const last = content.at(-1);
				let index = content.length;
				if (itemId || outputIndex !== undefined) {
					// Some streams only reveal the ID on completion. Attach late
					// metadata by either key, but only concatenate adjacent text.
					const known =
						(itemId ? reasoning.get(itemId) : undefined) ??
						(outputIndex !== undefined
							? reasoning.get(outputIndex)
							: undefined);
					if (known !== undefined && (!delta || known === index - 1))
						index = known;
					if (itemId) reasoning.set(itemId, index);
					if (outputIndex !== undefined) reasoning.set(outputIndex, index);
				} else if (
					last?.type === "reasoning" &&
					!last.id &&
					last.encryptedContent === undefined &&
					encryptedContent === undefined
				)
					index--;
				const prev = content[index];
				content[index] = {
					type: "reasoning",
					...(prev?.type === "reasoning" && prev),
					text: (prev?.text ?? "") + delta,
					...(itemId && { id: itemId }),
					...(encryptedContent !== undefined && { encryptedContent }),
				};
				break;
			}
			case "tool_call_delta": {
				const prev = calls.get(event.index);
				calls.set(event.index, {
					id: event.id || prev?.id || "",
					name: (prev?.name ?? "") + (event.name ?? ""),
					argumentsJson:
						(prev?.argumentsJson ?? "") + (event.argumentsDelta ?? ""),
				});
				break;
			}
		}
	}
	const toolCalls = [...calls].sort(([a], [b]) => a - b).map(([, c]) => c);
	if (toolCalls.some((c) => !c.id || !c.name))
		throw new DagentError("PROVIDER_STREAM", "Incomplete tool call");
	if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length)
		throw new DagentError("PROVIDER_STREAM", "Duplicate tool call ID");
	return {
		content,
		toolCalls,
		usage,
		finishReason: finishReason ?? (toolCalls.length ? "tool_calls" : "stop"),
	};
}
