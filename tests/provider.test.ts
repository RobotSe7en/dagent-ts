import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
	type ChatCompletionsConfig,
	ChatCompletionsProvider,
	type ModelRequest,
	type ModelStreamEvent,
	parseSSE,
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
