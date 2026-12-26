import { setTimeout as delay } from "node:timers/promises";
import {
	DagentError,
	extractAssistantText,
	isDagentError,
	type TokenUsage,
	throwIfAborted,
	type UserMessage,
} from "../protocol/index.js";
import { ThinkTagParser } from "./reasoning.js";
import { parseSSE } from "./sse.js";
import {
	collectModelResponse,
	type ModelProvider,
	type ModelRequest,
	type ModelStreamEvent,
} from "./types.js";

export interface ChatCompletionsConfig {
	readonly baseUrl: string;
	readonly model: string;
	readonly apiKey?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly retryBaseDelayMs?: number;
	readonly maxRetryDelayMs?: number;
	readonly extraBody?: Readonly<Record<string, unknown>>;
	readonly includeUsage?: boolean;
	readonly replayReasoning?: boolean;
	readonly fetch?: typeof fetch;
}
async function serializeParts(
	parts: UserMessage["content"],
	media: ModelRequest["media"],
) {
	if (parts.every((p) => p.type === "text"))
		return parts.map((p) => p.text).join("");
	return Promise.all(
		parts.map(async (p) => {
			if (p.type === "text") return p;
			if (!media)
				throw new DagentError("MEDIA_ERROR", "Media service required");
			try {
				const url = await media.toDataUrl(p.mediaId);
				return { type: "image_url", image_url: { url } };
			} catch (cause) {
				throw new DagentError("MEDIA_ERROR", "Cannot load image", { cause });
			}
		}),
	);
}
async function serialize(config: ChatCompletionsConfig, request: ModelRequest) {
	const messages: unknown[] = [];
	const system = [request.systemPrompt, request.summary]
		.filter(Boolean)
		.join("\n\n");
	if (system) messages.push({ role: "system", content: system });
	for (const msg of request.messages) {
		if (msg.role === "assistant") {
			const reasoning = config.replayReasoning
				? msg.content
						.filter((p) => p.type === "reasoning")
						.map((p) => p.text)
						.join("")
				: undefined;
			messages.push({
				role: msg.role,
				content: extractAssistantText(msg),
				reasoning_content: reasoning || undefined,
				tool_calls: msg.toolCalls?.length
					? msg.toolCalls.map((c) => ({
							id: c.id,
							type: "function",
							function: { name: c.name, arguments: c.argumentsJson },
						}))
					: undefined,
			});
		} else {
			messages.push({
				role: msg.role,
				tool_call_id: msg.role === "tool" ? msg.toolCallId : undefined,
				content: await serializeParts(msg.content, request.media),
			});
		}
	}
	return JSON.stringify({
		...config.extraBody,
		...request.extraBody,
		model: config.model,
		messages,
		stream: true,
		stream_options:
			config.includeUsage === false ? undefined : { include_usage: true },
		tools: request.tools?.length
			? request.tools.map((tool) => ({ type: "function", function: tool }))
			: undefined,
		...(request.temperature !== undefined
			? { temperature: request.temperature }
			: {}),
		...(request.maxOutputTokens !== undefined
			? { max_tokens: request.maxOutputTokens }
			: {}),
	});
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
	if (Object.values(result).some((n) => !Number.isSafeInteger(n) || n < 0))
		throw new DagentError("PROVIDER_STREAM", "Invalid usage");
	return result;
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

function redact(value: string, key?: string) {
	const clean = value
		.replace(/Bearer\s+\S+/gi, "[redacted]")
		.replace(/Authorization[^\r\n]*/gi, "[redacted]");
	return (key ? clean.replaceAll(key, "[redacted]") : clean).slice(0, 1024);
}
function retryAfter(header: string | null) {
	const value = header?.trim();
	if (!value) return;
	if (/^\d+(?:\.\d+)?$/.test(value)) {
		const ms = Number(value) * 1000;
		return Number.isFinite(ms) ? ms : undefined;
	}
	// Date.parse also accepts negative numbers and partial dates.
	const date = new Date(value);
	if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return;
	return Math.max(0, date.getTime() - Date.now());
}
export class ChatCompletionsProvider implements ModelProvider {
	readonly name = "chat-completions";
	readonly #config: ChatCompletionsConfig;
	constructor(config: ChatCompletionsConfig) {
		if (
			[
				config.maxRetries,
				config.retryBaseDelayMs,
				config.maxRetryDelayMs,
				config.timeoutMs,
			].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
		)
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Invalid retry or timeout option",
			);
		this.#config = config;
	}
	complete(request: ModelRequest) {
		return collectModelResponse(this.stream(request));
	}
	async *stream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
		const config = this.#config;
		const {
			apiKey,
			maxRetries = 2,
			retryBaseDelayMs = 250,
			maxRetryDelayMs = 10000,
		} = config;
		throwIfAborted(request.signal);
		const body = await serialize(config, request);
		const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
		const headers = {
			"Content-Type": "application/json",
			...config.headers,
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
		};
		let hasYieldedEvent = false;
		for (let attempt = 0; ; attempt++) {
			throwIfAborted(request.signal);
			const timeout = new AbortController();
			const signal = request.signal
				? AbortSignal.any([request.signal, timeout.signal])
				: timeout.signal;
			const timer =
				config.timeoutMs === undefined
					? undefined
					: setTimeout(() => timeout.abort(), config.timeoutMs);
			let wait = retryBaseDelayMs * 2 ** attempt;
			try {
				const response = await (config.fetch ?? fetch)(url, {
					method: "POST",
					body,
					headers,
					signal,
				});
				if (!response.ok) {
					const status = response.status;
					const message = redact(await response.text().catch(() => ""), apiKey);
					wait = retryAfter(response.headers.get("retry-after")) ?? wait;
					throw new DagentError(
						status === 429 ? "PROVIDER_RATE_LIMIT" : "PROVIDER_HTTP",
						`HTTP ${status} ${message}`,
						{ retryable: status === 429 || status >= 500, details: { status } },
					);
				}
				for await (const event of events(response, signal)) {
					hasYieldedEvent = true;
					yield event;
				}
				return;
			} catch (cause) {
				throwIfAborted(request.signal);
				if (timeout.signal.aborted)
					throw new DagentError(
						hasYieldedEvent ? "PROVIDER_STREAM" : "TIMEOUT",
						"Provider timeout",
						{ retryable: false },
					);
				if (hasYieldedEvent)
					throw new DagentError("PROVIDER_STREAM", "Stream interrupted", {
						cause: new Error(redact(String(cause), apiKey)),
					});
				const error = isDagentError(cause)
					? cause
					: new DagentError("PROVIDER_HTTP", "Network failure", {
							retryable: true,
							cause: new Error(redact(String(cause), apiKey)),
						});
				if (
					!error.retryable ||
					!["PROVIDER_HTTP", "PROVIDER_RATE_LIMIT"].includes(error.code) ||
					attempt >= maxRetries
				)
					throw error;
			} finally {
				clearTimeout(timer);
			}
			try {
				await delay(Math.min(wait, maxRetryDelayMs), undefined, {
					signal: request.signal,
				});
			} catch (cause) {
				throwIfAborted(request.signal);
				throw cause;
			}
		}
	}
}
