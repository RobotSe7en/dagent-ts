import { expect, it, vi } from "vitest";
import {
	type ChangeBatch,
	type ConversationState,
	createRunner,
	createUiTools,
	DagentError,
	type RunEvent,
	type UserMessage,
} from "../src/index.js";
import {
	createMemoryEnvironment,
	createMockProvider,
} from "../src/testing/index.js";
import { call, drain } from "./runtime-helpers.js";

const user = (text: string): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
});
const history: ConversationState = { messages: [user("old")] };
const pendingTurn = {
	toolCalls: [call("q", "ui_text", { title: "Title", message: "question" })],
};
const usage = {
	inputTokens: 2,
	outputTokens: 1,
	totalTokens: 3,
	cachedInputTokens: 1,
};

it.each(["completed", "paused"])(
	"publishes %s only after commit succeeds and seals steering before waiting",
	async (status) => {
		const ready = Promise.withResolvers<ChangeBatch>();
		const release = Promise.withResolvers<void>();
		const runner = createRunner({
			provider: createMockProvider([
				status === "paused" ? pendingTurn : { text: "ok" },
			]),
			env: createMemoryEnvironment(),
			tools: createUiTools(),
			eventChannelCapacity: 1,
			persistence: {
				async commit(batch) {
					ready.resolve(batch);
					await release.promise;
				},
			},
		});
		const handle = runner.run({ prompt: "go", conversation: history });
		const events: RunEvent[] = [];
		const consumer = (async () => {
			for await (const e of handle.events) events.push(e);
		})();
		const batch = await ready.promise;
		expect(
			events.some(
				(e) =>
					e.type === "interrupt.requested" ||
					e.type === "run.paused" ||
					e.type === "run.completed",
			),
		).toBe(false);
		expect(() => handle.steer("late")).toThrow(
			expect.objectContaining({ code: "INVALID_STATE" }),
		);
		release.resolve();
		await consumer;
		const result = await handle.result;
		expect(result.status).toBe(status);
		expect(events.at(-1)).toMatchObject({
			type: `run.${status}`,
			outcome: result,
		});
		if (result.status === "paused") {
			expect(events.at(-2)?.type).toBe("interrupt.requested");
			expect(batch.checkpoint).toBe(result.checkpoint);
			expect(batch.appendedMessages).toEqual([user("go")]);
		} else
			expect(batch.appendedMessages.map((m) => m.role)).toEqual([
				"user",
				"assistant",
			]);
		await runner.close();
	},
);

it("reserves distinct deltas for overlapping calls and flushes a custom loop's final addition", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const batches: ChangeBatch[] = [];
	let active = 0,
		peak = 0;
	const runner = createRunner({
		provider: createMockProvider([]),
		env: createMemoryEnvironment(),
		loop: {
			async run(ctx) {
				const first = ctx.commitTurn();
				ctx.conversation = {
					messages: [...ctx.conversation.messages, user("b")],
				};
				const second = ctx.commitTurn();
				await Promise.all([first, second]);
				ctx.conversation = {
					messages: [...ctx.conversation.messages, user("c")],
				};
				return { status: "completed", text: "ok" };
			},
		},
		persistence: {
			async commit(batch) {
				batches.push(batch);
				peak = Math.max(peak, ++active);
				started.resolve();
				await release.promise;
				active--;
			},
		},
	});
	const handle = runner.run({ prompt: "a", conversation: history });
	await started.promise;
	expect(batches).toHaveLength(1);
	release.resolve();
	expect(await handle.result).toMatchObject({ status: "completed" });
	expect(peak).toBe(1);
	expect(batches.map((b) => b.appendedMessages)).toEqual(
		["a", "b", "c"].map((s) => [user(s)]),
	);
	await runner.close();
});

it.each(["sync", "async", "other code", "persistence code"])(
	"stops queued and future commits after a %s failure, even if the loop catches it",
	async (mode) => {
		const cause =
			mode === "other code"
				? new DagentError("TIMEOUT", "slow")
				: mode === "persistence code"
					? new DagentError("PERSISTENCE_ERROR", "storage")
					: new Error("storage");
		const commit = vi.fn(() => {
			if (mode === "sync") throw cause;
			return Promise.reject(cause);
		});
		const runner = createRunner({
			provider: createMockProvider([]),
			env: createMemoryEnvironment(),
			persistence: { commit },
			loop: {
				async run(ctx) {
					const first = ctx.commitTurn();
					ctx.conversation = {
						messages: [...ctx.conversation.messages, user("b")],
					};
					const queued = ctx.commitTurn();
					await Promise.allSettled([first, queued]);
					ctx.conversation = {
						messages: [...ctx.conversation.messages, user("c")],
					};
					await Promise.allSettled([ctx.commitTurn()]);
					return { status: "completed", text: "should not complete" };
				},
			},
		});
		const handle = runner.run({ prompt: "a", conversation: history });
		const result = await handle.result;
		expect(commit).toHaveBeenCalledOnce();
		expect(result).toMatchObject({
			status: "failed",
			error: { code: "PERSISTENCE_ERROR" },
			conversation: history,
		});
		if (result.status === "failed")
			expect(
				mode === "persistence code" ? result.error : result.error.cause,
			).toBe(cause);
		expect((await drain(handle)).map((e) => e.type)).toEqual([
			"run.started",
			"run.failed",
		]);
		await runner.close();
	},
);

it.each(["completed", "paused"])(
	"keeps the prior confirmed snapshot and real usage when the %s commit fails",
	async (status) => {
		const provider = createMockProvider([
			{ toolCalls: [call("u", "unknown")], usage },
			{ ...(status === "paused" ? pendingTurn : { text: "ok" }), usage },
		]);
		const batches: ChangeBatch[] = [];
		const runner = createRunner({
			provider,
			env: createMemoryEnvironment(),
			tools: createUiTools(),
			persistence: {
				async commit(batch) {
					batches.push(batch);
					if (batch.turn === 2) throw new Error("failed final commit");
				},
			},
		});
		const handle = runner.run({ prompt: "go", conversation: history });
		const result = await handle.result;
		expect(result).toMatchObject({
			status: "failed",
			turns: 2,
			usage: { totalTokens: 6, cachedInputTokens: 2 },
			error: { code: "PERSISTENCE_ERROR" },
		});
		if (result.status === "failed")
			expect(result.conversation?.messages).toBe(
				provider.requests[1]?.messages,
			);
		expect(batches.map((b) => b.turn)).toEqual([1, 2]);
		const events = await drain(handle);
		expect(
			events
				.filter(
					(e) => e.type.startsWith("run.") || e.type === "interrupt.requested",
				)
				.map((e) => e.type),
		).toEqual(["run.started", "run.failed"]);
		await runner.close();
	},
);

it.each([true, false])(
	"drains a cancelled sink before dispose and distinguishes independent failure (cooperative=%s)",
	async (cooperative) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const trace: string[] = [];
		const runner = createRunner({
			provider: createMockProvider([{ text: "ok", usage }]),
			env: createMemoryEnvironment(
				{},
				{
					dispose() {
						trace.push("env");
					},
				},
			),
			persistence: {
				async commit(_, signal) {
					started.resolve();
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					await release.promise;
					trace.push("sink");
					if (cooperative) signal.throwIfAborted();
					throw new Error("store lost");
				},
			},
		});
		const handle = runner.run({ prompt: "a", conversation: history });
		await started.promise;
		const closing = runner.close();
		expect(trace).toEqual([]);
		release.resolve();
		await closing;
		expect(trace).toEqual(["sink", "env"]);
		const result = await handle.result;
		expect(result).toMatchObject({
			status: cooperative ? "aborted" : "failed",
			conversation: history,
			usage,
		});
		if (!cooperative)
			expect(result).toMatchObject({ error: { code: "PERSISTENCE_ERROR" } });
	},
);

it("attaches the compacted checkpoint and charges only fresh usage on a non-pending resume", async () => {
	const batches: ChangeBatch[] = [];
	const next = {
		inputTokens: 1,
		outputTokens: 2,
		totalTokens: 3,
		reasoningTokens: 0,
	};
	const runner = createRunner({
		provider: createMockProvider([{ text: "done", usage: next }]),
		env: createMemoryEnvironment(),
		persistence: {
			async commit(batch) {
				batches.push(batch);
			},
		},
		compactor: {
			async maybeCompact({ conversation }) {
				return {
					conversation: {
						summary: "prior",
						messages: conversation.messages.slice(1),
					},
					compactedMessageCount: 1,
				};
			},
		},
	});
	const checkpoint = {
		schemaVersion: 1,
		runId: "existing",
		turn: 2,
		usage,
		conversation: { messages: [user("drop"), user("keep")] },
	} as const;
	const handle = runner.run({ checkpoint, prompt: "new" });
	const result = await handle.result;
	expect(result).toMatchObject({
		status: "completed",
		turns: 3,
		usage: { totalTokens: 6, cachedInputTokens: 1, reasoningTokens: 0 },
	});
	expect(batches).toHaveLength(1);
	expect(batches[0]).toMatchObject({
		runId: "existing",
		turn: 3,
		compactedMessageCount: 1,
		summary: "prior",
		checkpoint: {
			turn: 3,
			conversation: {
				summary: "prior",
				messages: [user("keep"), user("new"), { role: "assistant" }],
			},
		},
		appendedMessages: [user("new"), { role: "assistant" }],
	});
	expect(batches[0]?.usageDelta).toStrictEqual(next);
	const invalid = runner.run({ checkpoint, maxTurns: 1 });
	await expect(invalid.result).rejects.toMatchObject({
		code: "INVALID_ARGUMENT",
	});
	expect(await drain(invalid)).toEqual([]);
	await runner.close();
});

it("does not resend old messages when a compactor reports work without removing a prefix", async () => {
	const batches: ChangeBatch[] = [];
	const runner = createRunner({
		env: createMemoryEnvironment(),
		provider: createMockProvider([{ text: "ok" }]),
		compactor: {
			async maybeCompact({ conversation }) {
				return {
					conversation: { ...conversation, summary: "short" },
					compactedMessageCount: 1,
				};
			},
		},
		persistence: {
			async commit(batch) {
				batches.push(batch);
			},
		},
	});
	expect(
		await runner.run({ conversation: history, prompt: "go" }).result,
	).toMatchObject({ status: "completed" });
	expect(batches).toMatchObject([
		{
			appendedMessages: [user("go"), { role: "assistant" }],
			compactedMessageCount: 1,
			checkpoint: {
				conversation: {
					messages: [user("old"), user("go"), { role: "assistant" }],
				},
			},
		},
	]);
	await runner.close();
});
