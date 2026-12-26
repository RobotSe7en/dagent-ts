import {
	DagentError,
	throwIfAborted,
	type UserMessage,
} from "../protocol/index.js";
import {
	countTokensViaEndpoint,
	fetchWithRetry,
	type HttpConfig,
	imageUrl,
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

export type ResponsesConfig = HttpConfig;

function inputParts(
	parts: UserMessage["content"],
	media: ModelRequest["media"],
) {
	return Promise.all(
		parts.map(async (part) =>
			part.type === "text"
				? { type: "input_text", text: part.text }
				: {
						type: "input_image",
						image_url: await imageUrl(media, part.mediaId),
					},
		),
	);
}

async function serialize(config: ResponsesConfig, request: ModelRequest) {
	const input: unknown[] = [];
	for (const message of request.messages) {
		const { role, content } = message;
		if (role === "user")
			input.push({ role, content: await inputParts(content, request.media) });
		else if (role === "tool") {
			const output = content.every((p) => p.type === "text")
				? content.map((p) => p.text).join("")
				: await inputParts(content, request.media);
			input.push({
				type: "function_call_output",
				call_id: message.toolCallId,
				output,
			});
		} else {
			for (const part of content) {
				if (part.type === "text") {
					if (part.text) input.push({ role, content: part.text });
				} else if (
					config.replayReasoning &&
					(part.id || part.encryptedContent)
				) {
					input.push({
						type: "reasoning",
						id: part.id,
						encrypted_content: part.encryptedContent,
						summary:
							part.text && !part.encrypted
								? [{ type: "summary_text", text: part.text }]
								: [],
					});
				}
			}
			for (const call of message.toolCalls ?? [])
				input.push({
					type: "function_call",
					call_id: call.id,
					name: call.name,
					arguments: call.argumentsJson,
				});
		}
	}
	const instructions = [request.systemPrompt, request.summary]
		.filter(Boolean)
		.join("\n\n");
	return JSON.stringify({
		store: false,
		...config.extraBody,
		...request.extraBody,
		model: config.model,
		input,
		stream: true,
		instructions: instructions || undefined,
		tools: request.tools?.length
			? request.tools.map(({ name, description, parameters }) => ({
					type: "function",
					name,
					description,
					parameters,
					strict: false,
				}))
			: undefined,
		...(request.maxOutputTokens !== undefined && {
			max_output_tokens: request.maxOutputTokens,
		}),
		...(request.temperature !== undefined && {
			temperature: request.temperature,
		}),
	});
}

interface Usage {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}
function usage(data: Usage) {
	const inputTokens = data.input_tokens ?? 0,
		outputTokens = data.output_tokens ?? 0;
	const cachedInputTokens = data.input_tokens_details?.cached_tokens;
	const reasoningTokens = data.output_tokens_details?.reasoning_tokens;
	return validateUsage({
		inputTokens,
		outputTokens,
		totalTokens: data.total_tokens ?? inputTokens + outputTokens,
		...(cachedInputTokens != null && { cachedInputTokens }),
		...(reasoningTokens != null && { reasoningTokens }),
	});
}

interface Item {
	type: string;
	id?: string;
	status?: string;
	call_id?: string;
	name?: string;
	arguments?: string;
	encrypted_content?: string | null;
	summary?: readonly { text: string }[];
}
interface WireEvent {
	type: string;
	item?: Item;
	item_id?: string;
	output_index?: number;
	arguments?: string;
	delta?: string;
	response?: {
		usage?: Usage;
		incomplete_details?: { reason?: string };
		output?: readonly Item[];
	};
}
const stringDeltas = new Set([
	"response.output_text.delta",
	"response.refusal.delta",
	"response.reasoning_summary_text.delta",
	"response.reasoning_text.delta",
	"response.reasoning.delta",
	"response.function_call_arguments.delta",
]);
function parseEvent(data: string): WireEvent {
	let event: WireEvent;
	try {
		event = JSON.parse(data);
	} catch {
		throw new DagentError("PROVIDER_STREAM", "Invalid stream JSON");
	}
	if (
		!event ||
		typeof event.type !== "string" ||
		(stringDeltas.has(event.type) && typeof event.delta !== "string") ||
		(event.output_index !== undefined &&
			(!Number.isSafeInteger(event.output_index) || event.output_index < 0))
	)
		throw new DagentError("PROVIDER_STREAM", "Invalid response event");
	return event;
}

// The wire item ID locates argument events. Only call_id pairs a result to its call.
class Calls {
	private readonly indices = new Map<string, number>();
	private readonly calls = new Map<
		number,
		{ hasArguments: boolean; closed: boolean }
	>();
	get size() {
		return this.calls.size;
	}
	get pending() {
		for (const call of this.calls.values()) if (!call.closed) return true;
		return false;
	}
	*read(event: WireEvent): Generator<ModelStreamEvent> {
		const { item, item_id, type } = event;
		const id = item?.id ?? item_id;
		const index = event.output_index ?? (id ? this.indices.get(id) : undefined);
		if (index === undefined)
			throw new DagentError("PROVIDER_STREAM", "Missing function call index");
		let call = this.calls.get(index);
		const delta = type === "response.function_call_arguments.delta";
		const args = delta ? event.delta : (item?.arguments ?? event.arguments);
		if (args != null && typeof args !== "string")
			throw new DagentError("PROVIDER_STREAM", "Invalid function arguments");
		if (!call) {
			if (
				!item?.call_id ||
				typeof item.call_id !== "string" ||
				!item.name ||
				typeof item.name !== "string"
			)
				throw new DagentError("PROVIDER_STREAM", "Incomplete function call");
			if (id) this.indices.set(id, index);
			call = { hasArguments: !!args, closed: false };
			this.calls.set(index, call);
			yield {
				type: "tool_call_delta",
				index,
				id: item.call_id,
				name: item.name,
				...(args && { argumentsDelta: args }),
			};
		} else if (args && (delta || !call.hasArguments)) {
			call.hasArguments = true;
			yield { type: "tool_call_delta", index, argumentsDelta: args };
		}
		if (type === "response.output_item.done")
			call.closed =
				item?.status !== "incomplete" && item?.status !== "in_progress";
	}
}

async function* events(
	response: Response,
	signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
	if (!response.body)
		throw new DagentError("PROVIDER_STREAM", "Missing stream");
	let parser = new ThinkTagParser();
	const calls = new Calls();
	const streamed = new Set<string | number>();
	for await (const data of parseSSE(response.body, signal)) {
		const event = parseEvent(data);
		const { item, type, delta = "", response: result } = event;
		switch (type) {
			case "response.output_text.delta":
				yield* parser.push(delta);
				break;
			case "response.refusal.delta":
				yield { type: "text_delta", delta };
				break;
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
			case "response.reasoning.delta": {
				if (delta) {
					if (event.item_id) streamed.add(event.item_id);
					if (event.output_index !== undefined)
						streamed.add(event.output_index);
				}
				yield {
					type: "reasoning_delta",
					delta,
					...(event.item_id && { itemId: event.item_id }),
					...(event.output_index !== undefined && {
						outputIndex: event.output_index,
					}),
				};
				break;
			}
			case "response.function_call_arguments.delta":
			case "response.function_call_arguments.done":
				yield* calls.read(event);
				break;
			case "response.output_item.added":
			case "response.output_item.done": {
				if (item?.type === "function_call") yield* calls.read(event);
				else if (
					type === "response.output_item.done" &&
					item?.type === "reasoning"
				) {
					if (
						(item.summary != null &&
							(!Array.isArray(item.summary) ||
								item.summary.some((part) => typeof part?.text !== "string"))) ||
						(item.encrypted_content != null &&
							typeof item.encrypted_content !== "string")
					)
						throw new DagentError("PROVIDER_STREAM", "Invalid reasoning item");
					const seenId = item.id !== undefined && streamed.has(item.id);
					const seen =
						seenId ||
						(event.output_index !== undefined &&
							streamed.has(event.output_index));
					const text = seen
						? ""
						: (item.summary?.map((s) => s.text).join("") ?? "");
					if (text || item.encrypted_content || (!seenId && item.id))
						yield {
							type: "reasoning_delta",
							delta: text,
							...(item.id && { itemId: item.id }),
							...(event.output_index !== undefined && {
								outputIndex: event.output_index,
							}),
							...(item.encrypted_content && {
								encryptedContent: item.encrypted_content,
							}),
						};
				} else if (
					type === "response.output_item.done" &&
					item?.type === "message"
				) {
					yield* parser.flush();
					parser = new ThinkTagParser();
				}
				break;
			}
			case "response.failed":
			case "error":
				throw new DagentError(
					"PROVIDER_STREAM",
					"Provider reported a failed response",
				);
			case "response.completed":
			case "response.incomplete": {
				yield* parser.flush();
				if (result?.usage) yield { type: "usage", usage: usage(result.usage) };
				const incomplete = type === "response.incomplete";
				if (
					incomplete &&
					(calls.pending ||
						result?.output?.some(
							(item) =>
								item.type === "function_call" &&
								(item.status === "incomplete" || item.status === "in_progress"),
						))
				)
					throw new DagentError("PROVIDER_STREAM", "Incomplete tool call");
				yield {
					type: "done",
					finishReason: incomplete
						? (result?.incomplete_details?.reason ?? "incomplete")
						: calls.size
							? "tool_calls"
							: "completed",
				};
				return;
			}
		}
	}
	throw new DagentError("PROVIDER_STREAM", "Incomplete response stream");
}

export class ResponsesProvider implements ModelProvider {
	readonly name = "responses";
	readonly #config: ResponsesConfig;
	declare readonly countTokens?: (request: ModelRequest) => Promise<number>;
	constructor(config: ResponsesConfig) {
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
		const body = await serialize(config, request);
		const url = `${config.baseUrl.replace(/\/+$/, "")}/responses`;
		yield* fetchWithRetry(config, url, body, request.signal, events);
	}
}
