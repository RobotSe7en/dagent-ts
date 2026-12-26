import { expect, it, vi } from "vitest";
import {
	assembleSystemPrompt,
	CacheAwareCompactor,
	type CompactionInput,
	type ConversationState,
	DEFAULT_SYSTEM_PROMPT,
	estimateContextTokens,
	estimateImageTokens,
	type Message,
	prepareContext,
	type ToolResultMessage,
} from "../src/index.js";

it("assembles the requested base, sections and length", () => {
	expect(assembleSystemPrompt()).toBe(DEFAULT_SYSTEM_PROMPT);
	expect(assembleSystemPrompt({ useDefaultBase: false })).toBe("");
	expect(assembleSystemPrompt({ basePrompt: "A", useDefaultBase: true })).toBe(
		`${DEFAULT_SYSTEM_PROMPT}\n\nA`,
	);
	expect(
		assembleSystemPrompt({
			basePrompt: "A",
			sections: [undefined, "   ", " BCD "],
			maxLength: 4,
		}),
	).toBe("A\n\nB");
	for (const maxLength of [0, -1, 1.5, NaN])
		expect(() => assembleSystemPrompt({ maxLength })).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
});
it("preserves the original state or passes full input to a compactor", async () => {
	const conversation = { messages: [] };
	const input = { conversation, systemPrompt: "base", tools: [] };
	expect((await prepareContext(input)).conversation).toBe(conversation);
	const result = {
		conversation: { messages: [], summary: "new" },
		compactedMessageCount: 3,
	};
	const maybeCompact = vi.fn(async () => result);
	expect(await prepareContext({ ...input, compactor: { maybeCompact } })).toBe(
		result,
	);
	expect(maybeCompact).toHaveBeenCalledWith(input);
});

const user = (text: string): Message => ({
	role: "user",
	content: [{ type: "text", text }],
});
const tool = (id: string, text: string): ToolResultMessage => ({
	role: "tool",
	toolCallId: id,
	toolName: "lookup",
	content: [{ type: "text", text }],
});
function batch(ids: string[], text: string): Message[] {
	return [
		{
			role: "assistant",
			content: [],
			toolCalls: ids.map((id) => ({ id, name: "lookup", argumentsJson: "{}" })),
		},
		...ids.map((id) => tool(id, text)),
	];
}
const config = {
	maxContextTokens: 200,
	reserveOutputTokens: 0,
	minRecentMessages: 1,
	toolPreviewChars: 32,
};

it("keeps the original reference through the high watermark and ignores cumulative run usage", async () => {
	const compactor = new CacheAwareCompactor({
		...config,
		reserveOutputTokens: 100,
	});
	const conversation = { messages: [user("hello"), user("world")] };
	const usage = {
		inputTokens: 1_000_000,
		outputTokens: 1,
		totalTokens: 1_000_001,
	};
	for (const tokenCounter of [undefined, async () => 85]) {
		expect(
			(await prepareContext({ compactor, conversation, usage, tokenCounter }))
				.conversation,
		).toBe(conversation);
	}
	const onlyTail = { messages: batch(["a", "b"], "x".repeat(1000)) };
	expect(
		(await compactor.maybeCompact({ conversation: onlyTail })).conversation,
	).toBe(onlyTail);
});
it("rejects invalid compactor and spill options", async () => {
	for (const patch of [
		{ maxContextTokens: 0 },
		{ maxContextTokens: NaN },
		{ reserveOutputTokens: 200 },
		{ reserveOutputTokens: -1 },
		{ reserveOutputTokens: 2.5 },
		{ highWaterRatio: 1.1 },
		{ lowWaterRatio: 0 },
		{ lowWaterRatio: 0.85 },
		{ minRecentMessages: 0 },
		{ toolPreviewChars: 0 },
	])
		expect(() => new CacheAwareCompactor({ ...config, ...patch })).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	for (const maxToolResultChars of [127, 128.5, Infinity])
		await expect(
			prepareContext({ conversation: { messages: [] }, maxToolResultChars }),
		).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});
it("trims only prefix tool echoes and keeps unchanged messages and the summary", async () => {
	const summarize = vi.fn(async () => "unused");
	const compactor = new CacheAwareCompactor({ ...config, summarize });
	const messages = [
		user("old"),
		...batch(["a", "b"], "x".repeat(1600)),
		user("latest"),
	];
	const conversation = { messages, summary: "prior" };
	const result = await compactor.maybeCompact({ conversation });
	expect(result.compactedMessageCount).toBe(2);
	expect(result.conversation.summary).toBe("prior");
	expect(result.conversation.messages).toHaveLength(5);
	for (const i of [0, 1, 4])
		expect(result.conversation.messages[i]).toBe(messages[i]);
	expect(result.conversation.messages[2]?.content[0]).toMatchObject({
		text: expect.stringContaining("[truncated]"),
	});
	expect(messages[2]?.content[0]).toMatchObject({ text: "x".repeat(1600) });
	expect(summarize).not.toHaveBeenCalled();
});
it("keeps the trimmed prefix when exact counting beats the local estimate", async () => {
	const messages = [...batch(["a"], "x".repeat(800)), user("中".repeat(125))];
	const tokenCounter = vi
		.fn()
		.mockResolvedValueOnce(200)
		.mockResolvedValueOnce(120);
	const result = await new CacheAwareCompactor(config).maybeCompact({
		conversation: { messages },
		tokenCounter,
	});
	expect(result.conversation.messages).toHaveLength(messages.length);
	expect(result.conversation.messages[0]).toBe(messages[0]);
	expect(estimateContextTokens(result)).toBeGreaterThan(120);
	expect(tokenCounter).toHaveBeenCalledTimes(2);
});
it("omits an empty summary when the protected tail alone fills the budget", async () => {
	const latest = user("中".repeat(200));
	const result = await new CacheAwareCompactor(config).maybeCompact({
		conversation: { messages: [user("old"), latest] },
	});
	expect(result.conversation).toStrictEqual({ messages: [latest] });
});
it("archives original groups and checks the new summary once with a remote counter", async () => {
	const messages = [
		...batch(["a", "b"], "x".repeat(1800)),
		user("y".repeat(500)),
		user("latest"),
	];
	const conversation = { summary: "previous", messages };
	const summarize = vi.fn(async () => "new summary");
	const tokenCounter = vi.fn(async (input: CompactionInput) =>
		estimateContextTokens(input),
	);
	const signal = new AbortController().signal;
	const result = await new CacheAwareCompactor({
		...config,
		summarize,
	}).maybeCompact({ conversation, signal, tokenCounter });
	expect(result.compactedMessageCount).toBe(4);
	expect(result.conversation).toEqual({
		messages: messages.slice(-1),
		summary: "new summary",
	});
	expect(summarize).toHaveBeenCalledWith({
		existingSummary: "previous",
		messages: messages.slice(0, 4),
		signal,
	});
	expect(tokenCounter).toHaveBeenCalledTimes(3);
	expect(tokenCounter.mock.calls[2]?.[0].conversation).toBe(
		result.conversation,
	);
});
it("accounts for the summary when moving a cut, without a remote count per group", async () => {
	const messages = [
		user("x".repeat(800)),
		...Array.from({ length: 20 }, () => user("a")),
	];
	const tokenCounter = vi.fn(async (input: CompactionInput) =>
		estimateContextTokens(input),
	);
	const compactor = new CacheAwareCompactor({
		...config,
		summarize: async () => "z".repeat(200),
	});
	const result = await compactor.maybeCompact({
		conversation: { messages },
		tokenCounter,
	});
	expect(result.compactedMessageCount).toBeGreaterThan(1);
	expect(estimateContextTokens(result)).toBeLessThanOrEqual(120);
	expect(tokenCounter).toHaveBeenCalledTimes(2);
});
it("bounds the default summary in small windows even when the archive is long", async () => {
	for (const word of ["x", "中"]) {
		const messages = Array.from({ length: 100 }, () => user(word.repeat(100)));
		const output = await new CacheAwareCompactor(config).maybeCompact({
			conversation: { messages },
		});
		expect(output.conversation.messages.at(-1)).toBe(messages.at(-1));
		expect(estimateContextTokens(output)).toBeLessThanOrEqual(120);
	}
});
it("keeps encrypted bytes out of the deterministic summary", async () => {
	const conversation: ConversationState = {
		messages: [
			{
				role: "assistant",
				content: [
					{
						type: "reasoning",
						text: "readable",
						id: "rs",
						encryptedContent: "secret",
					},
					{ type: "reasoning", text: "hidden", encrypted: true },
				],
			},
			user("latest"),
		],
	};
	const result = await new CacheAwareCompactor(config).maybeCompact({
		conversation,
		tokenCounter: async () => 500,
	});
	expect(result.conversation.summary).toContain("readable");
	expect(result.conversation.summary).not.toMatch(/secret|hidden/);
});
it("always chooses whole assistant and tool groups across seeded randomized boundaries", async () => {
	let seed = 137;
	const next = (n: number) => {
		seed = (seed * 48271) % 2147483647;
		return seed % n;
	};
	for (let round = 0; round < 100; round++) {
		const messages: Message[] = [];
		const ends = [0];
		for (let i = 0; i < 10; i++) {
			if (next(3))
				messages.push(
					...batch(
						Array.from({ length: next(5) + 1 }, (_, j) => `${i}-${j}`),
						"a".repeat(next(120)),
					),
				);
			else messages.push(user("word"));
			ends.push(messages.length);
		}
		const recent = next(messages.length) + 1;
		const compactor = new CacheAwareCompactor({
			...config,
			maxContextTokens: next(400) + 10,
			minRecentMessages: recent,
		});
		const result = await compactor.maybeCompact({ conversation: { messages } });
		const removed = messages.length - result.conversation.messages.length;
		expect(ends).toContain(removed);
		expect(result.conversation.messages.slice(-recent)).toEqual(
			messages.slice(-recent),
		);
		expect(result.conversation.messages.map((m) => m.role)).toEqual(
			messages.slice(removed).map((m) => m.role),
		);
	}
});
it("estimates the prompt, schema, multilingual text, calls and images without dropping images", async () => {
	const image = { type: "image", mediaId: "x", mimeType: "image/png" } as const;
	expect(estimateImageTokens(image)).toBe(1024);
	expect(estimateImageTokens(image, 200)).toBe(200);
	expect(estimateImageTokens({ ...image, width: 1, height: 1 })).toBe(85);
	expect(estimateImageTokens({ ...image, width: 280, height: 281 })).toBe(174);
	const conversation: ConversationState = {
		messages: [{ role: "user", content: [image] }],
	};
	expect(estimateContextTokens({ conversation })).toBeGreaterThanOrEqual(1024);
	const empty = { messages: [] };
	expect(
		estimateContextTokens({ conversation: empty, systemPrompt: "abcd中文" }),
	).toBe(3);
	expect(
		estimateContextTokens({
			conversation: empty,
			tools: [
				{ name: "query", description: "find", parameters: { type: "object" } },
			],
		}),
	).toBeGreaterThan(3);
	expect(
		(
			await prepareContext({
				conversation,
				compactor: new CacheAwareCompactor(config),
			})
		).conversation,
	).toBe(conversation);
});
it("spills once per long text part with unique paths, bounded previews and intact surrogate pairs", async () => {
	const long = "😀".repeat(400);
	const result = tool("same", long);
	const conversation = {
		messages: [
			user(long),
			{ ...result, content: [...result.content, ...result.content] },
			tool("short", "x".repeat(128)),
		],
	};
	const signal = new AbortController().signal;
	const storeArtifact = vi.fn(
		async (name: string, _content: string, _opts?: { signal?: AbortSignal }) =>
			`.dagent-artifacts/${name}`,
	);
	const options = { signal, maxToolResultChars: 128, storeArtifact };
	const first = await prepareContext({ ...options, conversation });
	expect(storeArtifact).toHaveBeenCalledTimes(2);
	expect(new Set(storeArtifact.mock.calls.map(([name]) => name)).size).toBe(2);
	expect(first.conversation.messages[0]).toBe(conversation.messages[0]);
	expect(first.conversation.messages[2]).toBe(conversation.messages[2]);
	for (const [i, [name, text, opts]] of storeArtifact.mock.calls.entries()) {
		expect(name).toMatch(/^tool-[a-f0-9-]{36}\.txt$/);
		expect(text).toBe(long);
		expect(opts?.signal).toBe(signal);
		const part = first.conversation.messages[1]?.content[i];
		if (part?.type !== "text") throw new Error("Expected preview");
		expect(part.text.length).toBeLessThanOrEqual(128);
		expect(part.text).toContain(`.dagent-artifacts/${name}`);
		expect(
			part.text.startsWith("😀") &&
				part.text.endsWith("😀") &&
				part.text.isWellFormed(),
		).toBe(true);
	}
	expect(
		(await prepareContext({ ...options, conversation: first.conversation }))
			.conversation,
	).toBe(first.conversation);
	expect(storeArtifact).toHaveBeenCalledTimes(2);
	expect(
		(await prepareContext({ conversation, maxToolResultChars: 128 }))
			.conversation,
	).toBe(conversation);
});
