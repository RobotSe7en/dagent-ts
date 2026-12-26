import { setTimeout as delay } from "node:timers/promises";
import {
	DagentError,
	extractAssistantText,
	isDagentError,
	type TokenUsage,
	throwIfAborted,
	type UserMessage,
} from "../protocol/index.js";
import type { ModelRequest } from "./types.js";

export interface HttpConfig {
	readonly baseUrl: string;
	readonly model: string;
	readonly apiKey?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
	readonly maxRetries?: number;
	readonly retryBaseDelayMs?: number;
	readonly maxRetryDelayMs?: number;
	readonly extraBody?: Readonly<Record<string, unknown>>;
	readonly tokenizeEndpoint?: string;
	readonly replayReasoning?: boolean;
	readonly fetch?: typeof fetch;
}

export async function imageUrl(media: ModelRequest["media"], id: string) {
	if (!media) throw new DagentError("MEDIA_ERROR", "Media service required");
	try {
		return await media.toDataUrl(id);
	} catch (cause) {
		throw new DagentError("MEDIA_ERROR", "Cannot load image", { cause });
	}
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
			return {
				type: "image_url",
				image_url: { url: await imageUrl(media, p.mediaId) },
			};
		}),
	);
}

export async function serializeChatMessagesAndTools(
	request: ModelRequest,
	config: HttpConfig,
) {
	const messages: unknown[] = [];
	const system = [request.systemPrompt, request.summary]
		.filter(Boolean)
		.join("\n\n");
	if (system) messages.push({ role: "system", content: system });
	for (const msg of request.messages) {
		if (msg.role === "assistant") {
			const reasoning = config.replayReasoning
				? msg.content
						.filter((p) => p.type === "reasoning" && !p.encrypted)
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

	return {
		messages,
		tools: request.tools?.length
			? request.tools.map((tool) => ({ type: "function", function: tool }))
			: undefined,
	};
}
export function validateUsage(result: TokenUsage) {
	if (Object.values(result).some((n) => !Number.isSafeInteger(n) || n < 0))
		throw new DagentError("PROVIDER_STREAM", "Invalid usage");
	return result;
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

export function validateHttpConfig(config: HttpConfig) {
	const { baseUrl, tokenizeEndpoint } = config;
	if (!URL.canParse(baseUrl))
		throw new DagentError("INVALID_ARGUMENT", "Invalid baseUrl");
	if (
		tokenizeEndpoint !== undefined &&
		(!tokenizeEndpoint.trim() || !URL.canParse(tokenizeEndpoint, baseUrl))
	)
		throw new DagentError("INVALID_ARGUMENT", "Invalid tokenizeEndpoint");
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
}
export async function* fetchWithRetry<T>(
	config: HttpConfig,
	url: string,
	body: string,
	requestSignal: AbortSignal | undefined,
	events: (response: Response, signal: AbortSignal) => AsyncIterable<T>,
): AsyncGenerator<T> {
	const {
		apiKey,
		maxRetries = 2,
		retryBaseDelayMs = 250,
		maxRetryDelayMs = 10000,
	} = config;

	const headers = {
		"Content-Type": "application/json",
		...config.headers,
		...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
	};
	let hasYieldedEvent = false;
	for (let attempt = 0; ; attempt++) {
		throwIfAborted(requestSignal);
		const timeout = new AbortController();
		const signal = requestSignal
			? AbortSignal.any([requestSignal, timeout.signal])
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
				throwIfAborted(signal);
				hasYieldedEvent = true;
				yield event;
			}
			return;
		} catch (cause) {
			throwIfAborted(requestSignal);
			if (timeout.signal.aborted)
				throw new DagentError(
					hasYieldedEvent ? "PROVIDER_STREAM" : "TIMEOUT",
					"Provider timeout",
					{ retryable: false },
				);
			if (isDagentError(cause) && cause.code === "PROVIDER_STREAM") throw cause;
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
				signal: requestSignal,
			});
		} catch (cause) {
			throwIfAborted(requestSignal);
			throw cause;
		}
	}
}

async function* tokenCount(response: Response) {
	const text = await response.text();
	let data: { count?: number; tokens?: unknown[] } | null;
	try {
		data = JSON.parse(text);
	} catch {
		throw new DagentError("PROVIDER_HTTP", "Invalid tokenize response");
	}
	const count =
		data?.count ??
		(Array.isArray(data?.tokens) ? data.tokens.length : undefined);
	if (count === undefined || !Number.isSafeInteger(count) || count < 0)
		throw new DagentError("PROVIDER_HTTP", "Invalid token count");
	yield count;
}

export async function countTokensViaEndpoint(
	config: HttpConfig,
	endpoint: string,
	request: ModelRequest,
): Promise<number> {
	throwIfAborted(request.signal);
	const url = new URL(endpoint, `${config.baseUrl.replace(/\/+$/, "")}/`);
	const payload = await serializeChatMessagesAndTools(request, config);
	const body = JSON.stringify({
		model: config.model,
		...payload,
		add_generation_prompt: true,
	});
	for await (const count of fetchWithRetry(
		config,
		url.href,
		body,
		request.signal,
		tokenCount,
	))
		return count;
	throw new DagentError("PROVIDER_HTTP", "Missing token count");
}
