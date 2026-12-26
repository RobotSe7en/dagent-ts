import {
	DagentError,
	type TokenUsage,
	throwIfAborted,
} from "../protocol/index.js";
import {
	countTokensViaEndpoint,
	fetchWithRetry,
	type HttpConfig,
	serializeChatMessagesAndTools,
	validateHttpConfig,
	validateUsage,
} from "./http.js";
import { ThinkTagParser } from "./reasoning.js";
import { parseSSE } from "./sse.js";
import {
	collectModelResponse,
	type ModelProvider,
	type ModelRequest,
	type ModelStreamEvent,
} from "./types.js";

export interface ChatCompletionsConfig extends HttpConfig {
	readonly includeUsage?: boolean;
}

interface WireUsage {
	prompt_tokens?: number | null;
	completion_tokens?: number | null;
	total_tokens?: number | null;
	prompt_tokens_details?: { cached_tokens?: number | null } | null;
	cache_read_input_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	completion_tokens_details?: { reasoning_tokens?: number | null } | null;
}
function usage(data: WireUsage): TokenUsage {
	const inputTokens = data.prompt_tokens ?? 0,
		outputTokens = data.completion_tokens ?? 0;
	const cachedInputTokens =
		data.prompt_tokens_details?.cached_tokens ??
		data.cache_read_input_tokens ??
		undefined;
	const cacheCreationInputTokens =
		data.cache_creation_input_tokens ?? undefined;
	const reasoningTokens =
		data.completion_tokens_details?.reasoning_tokens ?? undefined;
	const result = {
		inputTokens,
		outputTokens,
		totalTokens: data.total_tokens ?? inputTokens + outputTokens,
		...(cachedInputTokens !== undefined && { cachedInputTokens }),
		...(cacheCreationInputTokens !== undefined && { cacheCreationInputTokens }),
		...(reasoningTokens !== undefined && { reasoningTokens }),
	};
	return validateUsage(result);
}
interface WireToolCall {
	index: number;
	id?: string | null;
	function?: { name?: string | null; arguments?: string | null } | null;
}
interface Chunk {
	error?: unknown;
	usage?: WireUsage | null;
	choices?: {
		finish_reason?: string | null;
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			reasoning?: string | null;
			tool_calls?: WireToolCall[] | null;
		} | null;
	}[];
}
async function* events(
	response: Response,
	signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
	if (!response.body)
		throw new DagentError("PROVIDER_STREAM", "Missing stream");
	const parser = new ThinkTagParser();
	let finishReason: string | undefined;
	let received = false;
	for await (const data of parseSSE(response.body, signal)) {
		let chunk: Chunk;
		try {
			chunk = JSON.parse(data);
		} catch {
			throw new DagentError("PROVIDER_STREAM", "Invalid stream JSON");
		}
		if (
			!chunk ||
			chunk.error ||
			(!Array.isArray(chunk.choices) && !chunk.usage)
		)
			throw new DagentError("PROVIDER_STREAM", "Invalid provider chunk");
		const choice = chunk.choices?.[0];
		const delta = choice?.delta;
		const fields = [
			delta?.content,
			delta?.reasoning_content,
			delta?.reasoning,
			choice?.finish_reason,
		];
		if (
			fields.some((field) => field != null && typeof field !== "string") ||
			(delta?.tool_calls != null && !Array.isArray(delta.tool_calls))
		)
			throw new DagentError("PROVIDER_STREAM", "Invalid model delta");
		const reasoning = delta?.reasoning_content || delta?.reasoning;
		if (reasoning) yield { type: "reasoning_delta", delta: reasoning };
		if (delta?.content) yield* parser.push(delta.content);
		for (const call of delta?.tool_calls ?? []) {
			if (
				!call ||
				!Number.isSafeInteger(call.index) ||
				call.index < 0 ||
				[call.id, call.function?.name, call.function?.arguments].some(
					(field) => field != null && typeof field !== "string",
				)
			)
				throw new DagentError("PROVIDER_STREAM", "Invalid tool call delta");
			yield {
				type: "tool_call_delta",
				index: call.index,
				id: call.id ?? undefined,
				name: call.function?.name ?? undefined,
				argumentsDelta: call.function?.arguments ?? undefined,
			};
		}
		if (choice?.finish_reason) finishReason = choice.finish_reason;
		if (chunk.usage) yield { type: "usage", usage: usage(chunk.usage) };
		received = true;
	}
	yield* parser.flush();
	if (!received) throw new DagentError("PROVIDER_STREAM", "Empty response");
	yield { type: "done", finishReason: finishReason ?? "stop" };
}

/** OpenAI Chat tool messages support text only. Image results are sent as
 * image_url for compatible private backends. Use Responses for OpenAI tool images. */
export class ChatCompletionsProvider implements ModelProvider {
	readonly name = "chat-completions";
	readonly #config: ChatCompletionsConfig;
	declare readonly countTokens?: (request: ModelRequest) => Promise<number>;
	constructor(config: ChatCompletionsConfig) {
		validateHttpConfig(config);
		this.#config = config;
		const { tokenizeEndpoint } = config;
		if (tokenizeEndpoint)
			this.countTokens = (request) =>
				countTokensViaEndpoint(config, tokenizeEndpoint, request);
	}
	complete(request: ModelRequest) {
		return collectModelResponse(this.stream(request));
	}
	async *stream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
		const config = this.#config;
		throwIfAborted(request.signal);
		const payload = await serializeChatMessagesAndTools(request, config);
		const body = JSON.stringify({
			...config.extraBody,
			...request.extraBody,
			model: config.model,
			...payload,
			stream: true,
			stream_options:
				config.includeUsage === false ? undefined : { include_usage: true },
			...(request.temperature !== undefined
				? { temperature: request.temperature }
				: {}),
			...(request.maxOutputTokens !== undefined
				? { max_tokens: request.maxOutputTokens }
				: {}),
		});
		const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
		yield* fetchWithRetry(config, url, body, request.signal, events);
	}
}
