import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
	type ChatCompletionsConfig,
	ChatCompletionsProvider,
	collectModelResponse,
	createMediaService,
	type ModelRequest,
	type ModelStreamEvent,
	parseSSE,
	ResponsesProvider,
	ThinkTagParser,
} from "../src/index.js";

vi.mock("node:timers/promises", { spy: true });
const request: ModelRequest = { messages: [] };
function provider(
	fetch: typeof globalThis.fetch,
	options: Partial<ChatCompletionsConfig> = {},
) {
	return new ChatCompletionsProvider({
		model: "test",
		baseUrl: "https://example.com/v1",
		fetch,
		retryBaseDelayMs: 0,
		...options,
	});
}
function sse(...chunks: unknown[]) {
	return new Response(
		chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
			"data: [DONE]\n\n",
	);
}
function choice(delta: unknown, finish_reason?: string) {
	return { choices: [{ delta, finish_reason }] };
}
it("parses one byte at a time across CR/LF, ignores comments and cancels on DONE", async () => {
	const bytes = new TextEncoder().encode(
		": hi\r\ndata: 中😀\rdata: two\r\n\r\ndata: [DONE]\n\ndata: ignored\n\n",
	);
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
		},
		cancel,
	});
	expect(await collect(parseSSE(stream))).toEqual(["中😀\ntwo"]);
	expect(cancel).toHaveBeenCalledOnce();
	expect(
		await collect(
			parseSSE(
				new ReadableStream({
					start(c) {
						c.enqueue(new TextEncoder().encode("data:last"));
						c.close();
					},
				}),
			),
		),
	).toEqual(["last"]);
});
it("aborts pending SSE reads and releases the stream", async () => {
	const controller = new AbortController();
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>({ cancel });
	const pending = parseSSE(stream, controller.signal).next();
	controller.abort();
	await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
	expect(cancel).toHaveBeenCalledOnce();
	expect(stream.locked).toBe(false);
});
it.each([
	["<there>", "<there>", ""],
	["<<think>a</think>", "<", "a"],
	["<think>a</think>b<think>c</think>d", "bd", "ac"],
	["a<think>b</thi", "a", "b</thi"],
	["<th", "<th", ""],
	["<", "<", ""],
	["x<think></think>y", "xy", ""],
])("preserves tag boundaries in %s", (text, plain, reasoning) => {
	for (let i = 0; i <= text.length; i++) {
		const parser = new ThinkTagParser();
		const events = [
			...parser.push(text.slice(0, i)),
			...parser.push(text.slice(i)),
			...parser.flush(),
		];
		expect(events.every((e) => e.delta !== "")).toBe(true);
		expect(
			events
				.filter((e) => e.type === "text_delta")
				.map((e) => e.delta)
				.join(""),
		).toBe(plain);
		expect(
			events
				.filter((e) => e.type === "reasoning_delta")
				.map((e) => e.delta)
				.join(""),
		).toBe(reasoning);
	}
});
it("protects core fields, preserves a base path and emits late usage before done", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(
			choice({ reasoning_content: "think", content: "hello" }),
			choice({ reasoning: "why" }, "stop"),
			{
				choices: [],
				usage: {
					prompt_tokens: 4,
					completion_tokens: 2,
					total_tokens: 6,
					prompt_tokens_details: { cached_tokens: 3 },
					cache_creation_input_tokens: 1,
					completion_tokens_details: { reasoning_tokens: 2 },
				},
			},
		),
	);
	const p = provider(fetch, { extraBody: { model: "wrong", flag: 1 } });
	const events = await collect(
		p.stream({
			...request,
			systemPrompt: "A",
			summary: "B",
			extraBody: {
				flag: 2,
				stream: false,
				messages: [],
				stream_options: { include_usage: false },
			},
		}),
	);
	expect(fetch.mock.calls[0]?.[0]).toBe(
		"https://example.com/v1/chat/completions",
	);
	expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
		messages: [{ role: "system", content: "A\n\nB" }],
		flag: 2,
		model: "test",
		stream: true,
		stream_options: { include_usage: true },
	});
	expect(events).toEqual([
		{ type: "reasoning_delta", delta: "think" },
		{ type: "text_delta", delta: "hello" },
		{ type: "reasoning_delta", delta: "why" },
		{
			type: "usage",
			usage: {
				inputTokens: 4,
				outputTokens: 2,
				totalTokens: 6,
				cachedInputTokens: 3,
				cacheCreationInputTokens: 1,
				reasoningTokens: 2,
			},
		},
		{ type: "done", finishReason: "stop" },
	]);
});
it("assembles parallel tool call fragments by index and serializes history", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(
			choice({
				tool_calls: [
					{ index: 1, id: "b", function: { name: "two", arguments: "{}" } },
					{ index: 0, id: "a", function: { name: "one", arguments: '{"x":' } },
				],
			}),
			choice(
				{ tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
				"tool_calls",
			),
			{ choices: [], usage: { cache_read_input_tokens: 7 } },
		),
	);
	const p = provider(fetch, { replayReasoning: true });
	const result = await p.complete(request);
	expect(result.toolCalls).toEqual([
		{ id: "a", name: "one", argumentsJson: '{"x":1}' },
		{ id: "b", name: "two", argumentsJson: "{}" },
	]);
	expect(result.usage.cachedInputTokens).toBe(7);
	await p.complete({
		messages: [
			{
				role: "assistant",
				content: [{ type: "reasoning", text: "r" }],
				toolCalls: result.toolCalls,
			},
			{
				role: "tool",
				toolName: "one",
				toolCallId: "a",
				content: [{ type: "text", text: "ok" }],
			},
		],
	});
	expect(
		JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).messages,
	).toMatchObject([
		{ reasoning_content: "r", tool_calls: [{ id: "a" }, { id: "b" }] },
		{ role: "tool", tool_call_id: "a", content: "ok" },
	]);
});
it("requires a media service for images", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(choice({ content: "ok" })),
	);
	const p = provider(fetch);
	const image = { type: "image", mediaId: "i", mimeType: "image/png" } as const;
	const messages = [{ role: "user", content: [image] }] as const;
	await expect(p.complete({ messages })).rejects.toMatchObject({
		code: "MEDIA_ERROR",
	});
	await p.complete({
		messages,
		media: {
			toDataUrl: async (id) => `data:${id}`,
			register: async () => image,
			getBytes: async () => undefined,
			has: () => true,
		},
	});
	expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain(
		'"image_url":{"url":"data:i"}',
	);
});
it.each(["20", new Date(Date.now() + 300000).toUTCString()])(
	"bounds Retry-After %s and retries network and HTTP failures",
	async (header) => {
		vi.mocked(delay).mockClear();
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockRejectedValueOnce(new TypeError("network"))
			.mockResolvedValueOnce(
				new Response("busy", {
					status: 429,
					headers: { "Retry-After": header },
				}),
			)
			.mockResolvedValueOnce(sse(choice({ content: "ok" })));
		expect(
			(await provider(fetch, { maxRetryDelayMs: 2 }).complete(request)).content,
		).toEqual([{ type: "text", text: "ok" }]);
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(vi.mocked(delay).mock.calls.map((args) => args[0])).toEqual([0, 2]);
	},
);
it("interrupts backoff on abort", async () => {
	const controller = new AbortController();
	const fetch = vi.fn(async () => new Response("down", { status: 503 }));
	const result = provider(fetch, { retryBaseDelayMs: 10000 }).complete({
		messages: [],
		signal: controller.signal,
	});
	setTimeout(() => controller.abort(), 20);
	await expect(result).rejects.toMatchObject({ code: "ABORTED" });
	expect(fetch).toHaveBeenCalledOnce();
});
it("never retries after the first semantic event", async () => {
	const fetch = vi.fn(
		async () =>
			new Response(
				`data: ${JSON.stringify(choice({ content: "x" }))}\n\ndata: invalid\n\n`,
			),
	);
	const events: ModelStreamEvent[] = [];
	await expect(
		(async () => {
			for await (const event of provider(fetch).stream(request))
				events.push(event);
		})(),
	).rejects.toMatchObject({ code: "PROVIDER_STREAM" });
	expect(events).toEqual([{ type: "text_delta", delta: "x" }]);
	expect(fetch).toHaveBeenCalledOnce();
});
it.each([400, 401, 429, 503])("redacts HTTP %i failures", async (status) => {
	const apiKey = "secret-abc";
	const fetch = vi.fn(
		async () =>
			new Response(`Authorization: Bearer other-key ${apiKey}`, { status }),
	);
	const result = provider(fetch, { apiKey, maxRetries: 1 }).complete(request);
	const retryable = status === 429 || status >= 500;
	await expect(result).rejects.toMatchObject({
		code: status === 429 ? "PROVIDER_RATE_LIMIT" : "PROVIDER_HTTP",
		retryable,
		details: { status },
	});
	const error = await result.catch((e) => e);
	expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(
		/secret-abc|Authorization|other-key/,
	);
	expect(fetch).toHaveBeenCalledTimes(retryable ? 2 : 1);
});
async function collect<T>(stream: AsyncIterable<T>) {
	const result: T[] = [];
	for await (const event of stream) result.push(event);
	return result;
}
it("treats malformed model data as a stream error before any yield", async () => {
	for (const delta of [
		{ content: 42 },
		{ tool_calls: [{ index: -1 }] },
		{ reasoning_content: [] },
	]) {
		const fetch = vi.fn(async () => sse(choice(delta)));
		await expect(provider(fetch).complete(request)).rejects.toMatchObject({
			code: "PROVIDER_STREAM",
		});
		expect(fetch).toHaveBeenCalledOnce();
	}
});
it("cancels stalled readers on timeout without replaying any output", async () => {
	for (const yielded of [false, true]) {
		const cancel = vi.fn();
		const fetch = vi.fn(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							if (yielded)
								controller.enqueue(
									new TextEncoder().encode(
										`data: ${JSON.stringify(choice({ content: "x" }))}\n\n`,
									),
								);
						},
						cancel,
					}),
				),
		);
		await expect(
			provider(fetch, { timeoutMs: 20 }).complete(request),
		).rejects.toMatchObject({
			code: yielded ? "PROVIDER_STREAM" : "TIMEOUT",
			retryable: false,
		});
		expect(fetch).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	}
});
it("redacts echoed secrets in transport failures and their causes", async () => {
	const fetch = vi.fn(async () => {
		throw new TypeError("my-key Bearer abc");
	});
	const p = provider(fetch, { apiKey: "my-key", maxRetries: 0 });
	const err = await p.complete(request).catch((e) => e);
	expect(err.code).toBe("PROVIDER_HTTP");
	expect(String(err.cause)).not.toMatch(/my-key|abc/);
});

it("keeps the original SSE failure and releases the lock when cancellation rejects", async () => {
	const cancel = vi.fn(async () => {
		throw new Error("cancel failed");
	});
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(new TextEncoder().encode("data: first\n\n"));
		},
		cancel,
	});
	const parser = parseSSE(stream);
	expect((await parser.next()).value).toBe("first");
	const original = new Error("consumer failed");
	await expect(parser.throw(original)).rejects.toBe(original);
	expect(cancel).toHaveBeenCalledOnce();
	expect(stream.locked).toBe(false);
});

it("omits null usage metrics, falls back to cache reads and preserves explicit zeroes", async () => {
	const totals = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
	const expected = { inputTokens: 3, outputTokens: 1, totalTokens: 4 };
	const fetch = async () =>
		sse(
			{
				choices: [],
				usage: {
					...totals,
					prompt_tokens_details: null,
					cache_read_input_tokens: null,
					cache_creation_input_tokens: null,
					completion_tokens_details: { reasoning_tokens: null },
				},
			},
			{
				choices: [],
				usage: {
					...totals,
					prompt_tokens_details: { cached_tokens: null },
					cache_read_input_tokens: 2,
					completion_tokens_details: null,
				},
			},
			{
				choices: [],
				usage: {
					...totals,
					prompt_tokens_details: { cached_tokens: 0 },
					cache_read_input_tokens: 2,
					cache_creation_input_tokens: 0,
					completion_tokens_details: { reasoning_tokens: 0 },
				},
			},
		);
	expect(await collect(provider(fetch).stream(request))).toStrictEqual([
		{ type: "usage", usage: expected },
		{ type: "usage", usage: { ...expected, cachedInputTokens: 2 } },
		{
			type: "usage",
			usage: {
				...expected,
				cachedInputTokens: 0,
				cacheCreationInputTokens: 0,
				reasoningTokens: 0,
			},
		},
		{ type: "done", finishReason: "stop" },
	]);
});
it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
	"rejects invalid optional usage %s",
	async (n) => {
		const fetch = async () =>
			sse({ choices: [], usage: { cache_creation_input_tokens: n } });
		await expect(provider(fetch).complete(request)).rejects.toMatchObject({
			code: "PROVIDER_STREAM",
		});
	},
);

it("normalizes null tool fragments and preserves the ID across empty continuations", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(
			choice({
				tool_calls: [
					{ index: 0, id: "id", function: { name: "read_", arguments: "{" } },
				],
			}),
			choice({
				tool_calls: [
					{ index: 0, id: null, function: { name: null, arguments: null } },
				],
			}),
			choice({
				tool_calls: [
					{ index: 0, id: "", function: { name: "", arguments: "" } },
				],
			}),
			choice(
				{
					tool_calls: [
						{ index: 0, function: { name: "file", arguments: "}" } },
					],
				},
				"tool_calls",
			),
		),
	);
	const p = provider(fetch);
	const events = await collect(p.stream(request));
	expect(events[1]).toStrictEqual({
		type: "tool_call_delta",
		index: 0,
		id: undefined,
		name: undefined,
		argumentsDelta: undefined,
	});
	const response = await p.complete({
		messages: [{ role: "assistant", content: [], toolCalls: [] }],
	});
	expect(response.toolCalls).toEqual([
		{ id: "id", name: "read_file", argumentsJson: "{}" },
	]);
	expect(
		JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).messages[0],
	).not.toHaveProperty("tool_calls");
});

it.each(["   ", "-1", "invalid", "0x10", "2020-01-01"])(
	"falls back to exponential backoff for invalid Retry-After %j",
	async (header) => {
		const failure = () => {
			const response = new Response("busy", { status: 429 });
			// Native Headers trims whitespace before the provider sees the value.
			vi.spyOn(response.headers, "get").mockReturnValue(header);
			return response;
		};
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(failure())
			.mockResolvedValueOnce(failure())
			.mockResolvedValueOnce(sse(choice({ content: "ok" })));
		vi.mocked(delay).mockClear();
		await provider(fetch, { retryBaseDelayMs: 3 }).complete(request);
		expect(vi.mocked(delay).mock.calls.map((args) => args[0])).toEqual([3, 6]);
	},
);

const base = {
	model: "test",
	baseUrl: "https://host/api/v1",
	retryBaseDelayMs: 0,
};
const completed = {
	type: "response.completed",
	response: {
		usage: {
			input_tokens: 10,
			output_tokens: 4,
			total_tokens: 14,
			input_tokens_details: { cached_tokens: 3 },
			output_tokens_details: { reasoning_tokens: 2 },
		},
	},
};
const addCall = (index: number, args = "") => ({
	type: "response.output_item.added",
	output_index: index,
	item: {
		type: "function_call",
		id: `item${index}`,
		call_id: `call${index}`,
		name: `tool${index}`,
		arguments: args,
	},
});
const argsDone = (index: number, args: string) => ({
	type: "response.function_call_arguments.done",
	item_id: `item${index}`,
	arguments: args,
});
const callDone = (index: number, args: string) => ({
	...addCall(index, args),
	type: "response.output_item.done",
});
const argDelta = "response.function_call_arguments.delta";

it("ignores extension deltas but rejects malformed text deltas", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			sse(
				{ type: "custom.delta", delta: {} },
				{ type: "response.output_text.delta", delta: "ok" },
				completed,
			),
		)
		.mockResolvedValueOnce(
			sse({ type: "response.output_text.delta", delta: {} }, completed),
		);
	const provider = new ResponsesProvider({ ...base, fetch });
	expect((await provider.complete(request)).content).toEqual([
		{ type: "text", text: "ok" },
	]);
	await expect(provider.complete(request)).rejects.toMatchObject({
		code: "PROVIDER_STREAM",
	});
});
it("emits streamed summaries once when the final item has a different set of keys", async () => {
	const fetch = async () =>
		sse(
			{
				type: "response.reasoning_summary_text.delta",
				output_index: 0,
				delta: "first",
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { id: "r0", type: "reasoning", summary: [{ text: "first" }] },
			},
			{
				type: "response.reasoning_text.delta",
				output_index: 1,
				item_id: "r1",
				delta: "second",
			},
			{
				type: "response.output_item.done",
				output_index: 1,
				item: {
					type: "reasoning",
					summary: [{ text: "second" }],
					encrypted_content: "sealed",
				},
			},
			completed,
		);
	const result = await new ResponsesProvider({ ...base, fetch }).complete(
		request,
	);
	expect(result.content).toEqual([
		{ type: "reasoning", id: "r0", text: "first" },
		{ type: "reasoning", id: "r1", text: "second", encryptedContent: "sealed" },
	]);
});
it("rejects invalid summary entries as stream errors without retrying", async () => {
	for (const part of [null, {}, { text: 42 }]) {
		const fetch = vi.fn(async () =>
			sse(
				{
					type: "response.output_item.done",
					item: { type: "reasoning", summary: [part] },
				},
				completed,
			),
		);
		await expect(
			new ResponsesProvider({ ...base, fetch }).complete(request),
		).rejects.toMatchObject({ code: "PROVIDER_STREAM" });
		expect(fetch).toHaveBeenCalledOnce();
	}
});
it("validates provider URLs and blank tokenizer endpoints before requests", () => {
	for (const Provider of [ChatCompletionsProvider, ResponsesProvider])
		for (const patch of [
			{ baseUrl: " " },
			{ baseUrl: "invalid" },
			{ tokenizeEndpoint: "" },
			{ tokenizeEndpoint: "   " },
			{ tokenizeEndpoint: "https://[" },
		])
			expect(() => new Provider({ ...base, ...patch })).toThrow(
				expect.objectContaining({ code: "INVALID_ARGUMENT" }),
			);
});
it("retries an interrupted tokenize body, never malformed JSON", async () => {
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new TypeError("socket closed"));
		},
	});
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(new Response(broken))
		.mockResolvedValueOnce(Response.json({ count: 12 }))
		.mockResolvedValueOnce(new Response("{"));
	const provider = new ChatCompletionsProvider({
		...base,
		fetch,
		tokenizeEndpoint: "/tokenize",
	});
	expect(await provider.countTokens?.(request)).toBe(12);
	await expect(provider.countTokens?.(request)).rejects.toMatchObject({
		code: "PROVIDER_HTTP",
		retryable: false,
	});
	expect(fetch).toHaveBeenCalledTimes(3);
});

it("collects interleaved sparse indices by call_id and applies only the first nonempty arguments fallback", async () => {
	const p = new ResponsesProvider({
		...base,
		fetch: async () =>
			sse(
				addCall(5),
				addCall(1, '{"a":'),
				addCall(8),
				addCall(9),
				{ type: argDelta, item_id: "item5", delta: "{" },
				{ type: argDelta, output_index: 1, delta: "1}" },
				{ type: argDelta, item_id: "item5", delta: "}" },
				argsDone(5, "{}"),
				argsDone(8, "{}"),
				callDone(5, "{}"),
				callDone(8, "{}"),
				callDone(1, '{"a":1}'),
				callDone(9, "{}"),
				completed,
			),
	});
	const model = await p.complete(request);
	expect(model.toolCalls).toEqual(
		[1, 5, 8, 9].map((i) => ({
			id: `call${i}`,
			name: `tool${i}`,
			argumentsJson: i === 1 ? '{"a":1}' : "{}",
		})),
	);
	expect(model.finishReason).toBe("tool_calls");
	expect(model.usage).toStrictEqual({
		inputTokens: 10,
		outputTokens: 4,
		totalTokens: 14,
		cachedInputTokens: 3,
		reasoningTokens: 2,
	});
});
it("preserves named reasoning items, hides anonymous think tags on replay and protects Responses request fields", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(
			{
				type: "response.reasoning_summary_text.delta",
				item_id: "r1",
				delta: "sum",
			},
			{
				type: "response.reasoning_summary_text.delta",
				item_id: "r1",
				delta: "mary",
			},
			{
				type: "response.output_item.done",
				item: {
					type: "reasoning",
					id: "r1",
					summary: [{ text: "summary" }],
					encrypted_content: "one",
				},
			},
			{
				type: "response.output_item.done",
				item: {
					type: "reasoning",
					id: "r2",
					summary: [{ text: "two" }],
					encrypted_content: "second",
				},
			},
			{
				type: "response.output_item.done",
				item: { type: "reasoning", id: "r3", encrypted_content: "three" },
			},
			{ type: "response.output_text.delta", delta: "<thi" },
			{ type: "response.output_text.delta", delta: "nk>private</think>hi" },
			{ type: "response.refusal.delta", delta: "!" },
			{ type: "response.reasoning_text.delta", delta: "native", item_id: "r4" },
			{ type: "response.reasoning.delta", delta: " text", item_id: "r4" },
			completed,
		),
	);
	const provider = new ResponsesProvider({
		...base,
		fetch,
		replayReasoning: true,
		extraBody: { model: "bad", stream: false, input: [], flag: true },
	});
	const first = await provider.complete(request);
	expect(first.content).toEqual([
		{ type: "reasoning", id: "r1", text: "summary", encryptedContent: "one" },
		{ type: "reasoning", id: "r2", text: "two", encryptedContent: "second" },
		{ type: "reasoning", id: "r3", text: "", encryptedContent: "three" },
		{ type: "reasoning", text: "private" },
		{ type: "text", text: "hi!" },
		{ type: "reasoning", text: "native text", id: "r4" },
	]);
	expect(fetch.mock.calls[0]?.[0]).toBe("https://host/api/v1/responses");
	expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
		store: false,
		model: "test",
		input: [],
		stream: true,
		flag: true,
	});
	const tool = {
		name: "find",
		description: "lookup",
		parameters: { type: "object" },
	};
	await provider.complete({
		messages: [
			{ role: "user", content: [{ type: "text", text: "query" }] },
			{
				role: "assistant",
				content: first.content,
				toolCalls: [{ name: "find", id: "c", argumentsJson: "{}" }],
			},
			{
				role: "tool",
				content: [{ type: "text", text: "ok" }],
				toolName: "find",
				toolCallId: "c",
			},
		],
		tools: [tool],
		systemPrompt: "base",
		summary: "context",
		temperature: 0,
		maxOutputTokens: 15,
		extraBody: { stream: false, model: "wrong", input: [], store: true },
	});
	expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toStrictEqual({
		store: true,
		model: "test",
		stream: true,
		flag: true,
		instructions: "base\n\ncontext",
		temperature: 0,
		max_output_tokens: 15,
		tools: [{ ...tool, type: "function", strict: false }],
		input: [
			{ role: "user", content: [{ type: "input_text", text: "query" }] },
			{
				type: "reasoning",
				id: "r1",
				summary: [{ type: "summary_text", text: "summary" }],
				encrypted_content: "one",
			},
			{
				type: "reasoning",
				id: "r2",
				summary: [{ type: "summary_text", text: "two" }],
				encrypted_content: "second",
			},
			{ type: "reasoning", id: "r3", summary: [], encrypted_content: "three" },
			{ role: "assistant", content: "hi!" },
			{
				type: "reasoning",
				id: "r4",
				summary: [{ type: "summary_text", text: "native text" }],
			},
			{ type: "function_call", call_id: "c", name: "find", arguments: "{}" },
			{ type: "function_call_output", call_id: "c", output: "ok" },
		],
	});
});
it("never concatenates anonymous ciphertext blocks with one another or with plain reasoning", async () => {
	async function* events(): AsyncGenerator<ModelStreamEvent> {
		for (const encryptedContent of ["first", "second"])
			yield { type: "reasoning_delta", delta: "", encryptedContent };
		yield { type: "reasoning_delta", delta: "hello" };
		yield { type: "reasoning_delta", delta: "!" };
	}
	expect((await collectModelResponse(events())).content).toEqual([
		{ type: "reasoning", text: "", encryptedContent: "first" },
		{ type: "reasoning", text: "", encryptedContent: "second" },
		{ type: "reasoning", text: "hello!" },
	]);
});
it("requires a terminal event and refuses to dispatch incomplete tool calls", async () => {
	const incomplete = {
		type: "response.incomplete",
		response: {
			...completed.response,
			incomplete_details: { reason: "max_output_tokens" },
		},
	};
	for (const chunks of [
		[],
		[{ type: "response.output_text.delta", delta: "partial" }],
		[addCall(0, "{"), incomplete],
		[addCall(0), argsDone(0, "{}"), incomplete],
		[
			addCall(0),
			{
				...callDone(0, "{}"),
				item: { ...callDone(0, "{}").item, status: "incomplete" },
			},
			incomplete,
		],
		[{ type: "response.failed" }],
		[{ type: "error" }],
		[{ type: "response.completed", response: { usage: { input_tokens: -1 } } }],
	]) {
		const fetch = vi.fn(async () => sse(...chunks));
		await expect(
			new ResponsesProvider({ ...base, fetch }).complete(request),
		).rejects.toMatchObject({ code: "PROVIDER_STREAM" });
		expect(fetch).toHaveBeenCalledOnce();
	}
	const success = new ResponsesProvider({
		...base,
		fetch: async () =>
			sse({ type: "response.output_text.delta", delta: "abc<th" }, incomplete),
	});
	expect(await success.complete(request)).toMatchObject({
		content: [{ type: "text", text: "abc<th" }],
		finishReason: "max_output_tokens",
		usage: { totalTokens: 14 },
	});
});
it("retries Responses only before output and redacts transport failures", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(new Response("busy", { status: 503 }))
		.mockResolvedValueOnce(sse(completed));
	const p = new ResponsesProvider({ ...base, fetch, apiKey: "secret-key" });
	expect((await p.complete(request)).finishReason).toBe("completed");
	expect(fetch).toHaveBeenCalledTimes(2);
	fetch.mockRejectedValue(new Error("secret-key Authorization: Bearer secret"));
	await expect(p.complete(request)).rejects.toMatchObject({
		code: "PROVIDER_HTTP",
		cause: expect.objectContaining({
			message: expect.not.stringMatching(/secret|Authorization/),
		}),
	});
});
it.each([ChatCompletionsProvider, ResponsesProvider])(
	"configures vLLM counting only on request for %s",
	async (Provider) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json({ count: 0, tokens: [99] }),
		);
		const config = { ...base, fetch, replayReasoning: true };
		expect(new Provider(config).countTokens).toBeUndefined();
		const tool = {
			name: "lookup",
			description: "find",
			parameters: { type: "object" },
		};
		const input: ModelRequest = {
			systemPrompt: "sys",
			summary: "old",
			tools: [tool],
			messages: [
				{ role: "user", content: [{ type: "text", text: "abc" }] },
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "readable", encryptedContent: "secret" },
						{ type: "reasoning", text: "", encryptedContent: "cipher" },
					],
				},
			],
		};
		const p = new Provider({ ...config, tokenizeEndpoint: "/tokenize" });
		expect(await p.countTokens?.(input)).toBe(0);
		expect(fetch.mock.calls[0]?.[0]).toBe("https://host/tokenize");
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
			model: "test",
			add_generation_prompt: true,
			tools: [{ type: "function", function: tool }],
			messages: [
				{ role: "system", content: "sys\n\nold" },
				{ role: "user", content: "abc" },
				{ role: "assistant", content: "", reasoning_content: "readable" },
			],
		});
		fetch.mockResolvedValueOnce(Response.json({ tokens: [8, 9] }));
		const endpoint = "https://other/tokenize";
		expect(
			await new Provider({
				...config,
				tokenizeEndpoint: endpoint,
			}).countTokens?.(request),
		).toBe(2);
		expect(fetch.mock.calls[1]?.[0]).toBe(endpoint);
		for (const invalid of [
			{ count: -1 },
			{ count: 1.5 },
			{ tokens: "bad" },
			{},
		]) {
			fetch.mockResolvedValueOnce(Response.json(invalid));
			await expect(p.countTokens?.(request)).rejects.toMatchObject({
				code: "PROVIDER_HTTP",
			});
		}
		await expect(
			p.countTokens?.({ ...request, signal: AbortSignal.abort() }),
		).rejects.toMatchObject({ code: "ABORTED" });
	},
);
it("sends tool image URLs for compatible Chat backends, without encrypted reasoning", async () => {
	const media = createMediaService();
	const image = await media.register(
		Buffer.from("47494638396102000200000000", "hex"),
	);
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sse(choice({ content: "ok" })),
	);
	const messages: ModelRequest["messages"] = [
		{
			role: "assistant",
			content: [{ type: "reasoning", text: "", encryptedContent: "secret" }],
			toolCalls: [{ id: "c", name: "read_image", argumentsJson: "{}" }],
		},
		{ role: "tool", toolName: "read_image", toolCallId: "c", content: [image] },
	];
	await provider(fetch, { replayReasoning: true }).complete({
		media,
		messages,
	});
	const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
	expect(body.messages[0]).not.toHaveProperty("reasoning_content");
	expect(body.messages[1]).toEqual({
		role: "tool",
		tool_call_id: "c",
		content: [
			{
				type: "image_url",
				image_url: { url: await media.toDataUrl(image.mediaId) },
			},
		],
	});
	await expect(
		new ResponsesProvider({ ...base, fetch }).complete({ messages }),
	).rejects.toMatchObject({ code: "MEDIA_ERROR" });
});

it("attaches a late encrypted completion to its own item and rejects pending calls listed in the terminal response", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(
			sse(
				{
					type: "response.reasoning_summary_text.delta",
					item_id: "first",
					delta: "summary",
				},
				{ type: "response.output_text.delta", delta: "answer" },
				{
					type: "response.output_item.done",
					item: {
						type: "reasoning",
						id: "first",
						encrypted_content: "secret",
						summary: [{ text: "summary" }],
					},
				},
				completed,
			),
		)
		.mockResolvedValueOnce(
			sse({
				type: "response.incomplete",
				response: {
					output: [{ type: "function_call", status: "in_progress" }],
				},
			}),
		);
	const provider = new ResponsesProvider({ ...base, fetch });
	expect((await provider.complete(request)).content).toEqual([
		{
			type: "reasoning",
			text: "summary",
			id: "first",
			encryptedContent: "secret",
		},
		{ type: "text", text: "answer" },
	]);
	await expect(provider.complete(request)).rejects.toMatchObject({
		code: "PROVIDER_STREAM",
	});
});
it("preserves timeout and redaction for /tokenize and resolves endpoints under the base path", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockImplementationOnce(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(init.signal?.reason),
						{ once: true },
					);
				}),
		)
		.mockResolvedValueOnce(
			new Response("tokenize-key Authorization: Bearer token", { status: 401 }),
		);
	const provider = new ResponsesProvider({
		...base,
		fetch,
		timeoutMs: 20,
		apiKey: "tokenize-key",
		tokenizeEndpoint: "tokenize",
	});
	await expect(provider.countTokens?.(request)).rejects.toMatchObject({
		code: "TIMEOUT",
	});
	expect(fetch.mock.calls[0]?.[0]).toBe("https://host/api/v1/tokenize");
	await expect(provider.countTokens?.(request)).rejects.toMatchObject({
		code: "PROVIDER_HTTP",
		message: expect.not.stringMatching(/tokenize-key|Authorization|Bearer/),
	});
	expect(fetch).toHaveBeenCalledTimes(2);
});
