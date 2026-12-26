import { setTimeout as wait } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
	AsyncChannel,
	createRunner,
	createWorkspaceTools,
	DagentError,
	defineTool,
	executeToolBatch,
	type ToolExecutionContext,
	ToolRegistry,
} from "../src/index.js";
import {
	createMemoryEnvironment,
	createMockProvider,
} from "../src/testing/index.js";

import { call, drain } from "./runtime-helpers.js";

function action(
	name: string,
	parallelSafe: boolean,
	run: (ctx: ToolExecutionContext) => Promise<void>,
) {
	return defineTool({
		name,
		description: name,
		parallelSafe,
		schema: z.object({}),
		async execute(_, ctx) {
			await run(ctx);
			return { content: [{ type: "text", text: ctx.toolCallId }] };
		},
	});
}
it("unblocks senders on abort or close and flushes completions before the terminal slot", async () => {
	const c = new AsyncChannel<number>(1);
	const controller = new AbortController();
	expect(await c.send(1)).toBe(true);
	const second = c.send(2, controller.signal);
	controller.abort();
	expect(await second).toBe(false);
	const third = c.send(3);
	expect(c.isClosed).toBe(false);
	c.closeWith(6, [4, 5]);
	expect(c.isClosed).toBe(true);
	c.closeWith(8, [7]);
	expect(await third).toBe(false);
	expect(await c.send(6)).toBe(false);
	const items = [];
	for await (const n of c) items.push(n);
	expect(items).toEqual([1, 4, 5, 6]);
	expect(() => c[Symbol.asyncIterator]()).toThrow(DagentError);
});
it("closes synchronously on iterator throw", async () => {
	const close = vi.fn();
	const c = new AsyncChannel(1, close);
	const iterator = c[Symbol.asyncIterator]();
	const pending = iterator.next();
	const thrown = iterator.throw?.(new Error("stop"));
	expect(close).toHaveBeenCalledOnce();
	expect(c.isClosed).toBe(true);
	c.closeWith(2, [1]);
	await expect(thrown).rejects.toThrow("stop");
	expect((await pending).done).toBe(true);
});
it("runs multiple turns with isolated history, sorted tools, cached usage and a continuation cursor", async () => {
	const usage = {
		inputTokens: 3,
		outputTokens: 2,
		totalTokens: 5,
		cachedInputTokens: 1,
	};
	const provider = createMockProvider([
		{
			reasoning: "inspect",
			toolCalls: [call("r", "read_file", { path: "f", limit: 1 })],
			usage,
		},
		{ text: "done", usage },
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment({ f: "a\nb" }),
		tools: createWorkspaceTools(),
		eventChannelCapacity: 1,
	});
	const conversation = { messages: [] };
	const handle = runner.run({
		runId: "demo",
		prompt: "read",
		conversation,
		allowedTools: ["read_file", "glob"],
	});
	const events = await drain(handle);
	expect(events.map((e) => e.type)).toEqual([
		"run.started",
		"turn.started",
		"model.reasoning_delta",
		"turn.completed",
		"tool.started",
		"tool.completed",
		"turn.started",
		"model.delta",
		"turn.completed",
		"run.completed",
	]);
	expect(events.every((e) => e.runId === "demo" && e.timestamp > 0)).toBe(true);
	expect(events.at(-1)).toMatchObject({ outcome: await handle.result });
	expect(await handle.result).toMatchObject({
		status: "completed",
		turns: 2,
		text: "done",
		usage: { cachedInputTokens: 2, totalTokens: 10 },
	});
	expect(conversation.messages).toEqual([]);
	expect(provider.requests[0]?.messages).toHaveLength(1);
	expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual([
		"glob",
		"read_file",
	]);
	expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
		toolCallId: "r",
		cursor: { offset: 2, limit: 1 },
	});
	await runner.close();
});
it("limits concurrent reads, isolates writes, and writes results back in model order", async () => {
	const trace: string[] = [];
	const gate = Promise.withResolvers<void>();
	let running = 0,
		peak = 0;
	const read = action("read", true, async ({ toolCallId: id }) => {
		trace.push(`start ${id}`);
		peak = Math.max(peak, ++running);
		if (id === "a") await gate.promise;
		if (id === "c") gate.resolve();
		running--;
		trace.push(`end ${id}`);
	});
	const write = action("write", false, async () => {
		trace.push(`write ${running}`);
	});
	const calls = ["a", "b", "c", "d", "e"].map((id) =>
		call(id, id === "d" ? "write" : "read"),
	);
	const provider = createMockProvider([{ toolCalls: calls }, { text: "ok" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: [read, write],
		maxToolConcurrency: 2,
	});
	const handle = runner.run({ prompt: "go" });
	expect(await handle.result).toMatchObject({ status: "completed" });
	expect(peak).toBe(2);
	expect(trace).toEqual([
		"start a",
		"start b",
		"end b",
		"start c",
		"end c",
		"end a",
		"write 0",
		"start e",
		"end e",
	]);
	expect(
		provider.requests[1]?.messages
			.filter((m) => m.role === "tool")
			.map((m) => m.toolCallId),
	).toEqual(["a", "b", "c", "d", "e"]);
	await runner.close();
});
it("pairs events for missing tools, invalid arguments and execution errors", async () => {
	const provider = createMockProvider([
		{
			toolCalls: [
				call("a", "unknown"),
				{ ...call("b", "bad"), argumentsJson: "{" },
				call("c", "bad"),
			],
		},
		{ text: "ok" },
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: [
			action("bad", true, async () => {
				throw new Error("boom");
			}),
		],
	});
	const events = await drain(runner.run({ prompt: "go" }));
	expect(events.filter((e) => e.type === "tool.started")).toHaveLength(3);
	expect(
		events.filter((e) => e.type === "tool.completed" && e.isError),
	).toHaveLength(3);
	expect(
		provider.requests[1]?.messages.filter(
			(m) => m.role === "tool" && m.isError,
		),
	).toHaveLength(3);
	await runner.close();
});
it("waits for all started tools and skips remaining work on abort", async () => {
	const started = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const trace: string[] = [];
	const read = action("read", true, async ({ toolCallId: id, signal }) => {
		trace.push(id);
		if (id === "b") started.resolve();
		await new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		if (id === "b") await release.promise;
		trace.push(`done ${id}`);
	});
	const provider = createMockProvider([
		{
			toolCalls: ["a", "b", "c", "d"].map((id) =>
				call(id, id === "d" ? "write" : "read"),
			),
		},
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: [
			read,
			action("write", false, async () => {
				trace.push("write");
			}),
		],
		maxToolConcurrency: 2,
	});
	const handle = runner.run({ prompt: "go" });
	const events = drain(handle);
	await started.promise;
	handle.abort("stop");
	await wait(5);
	expect(trace).toEqual(["a", "b", "done a"]);
	release.resolve();
	expect(await handle.result).toMatchObject({
		status: "aborted",
		reason: "stop",
	});
	expect(trace).toEqual(["a", "b", "done a", "done b"]);
	expect((await events).map((e) => e.type)).toEqual([
		"run.started",
		"turn.started",
		"turn.completed",
		"tool.started",
		"tool.started",
		"tool.completed",
		"tool.completed",
		"run.aborted",
	]);
	await runner.close();
});
it("uses the prepared conversation and reports compaction", async () => {
	const provider = createMockProvider([{ text: "done" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		compactor: {
			async maybeCompact({ conversation }) {
				return {
					conversation: { ...conversation, summary: "short" },
					compactedMessageCount: 2,
				};
			},
		},
	});
	const handle = runner.run({ prompt: "go" });
	expect((await drain(handle))[2]).toMatchObject({
		type: "context.compacted",
		turn: 1,
		compactedMessageCount: 2,
	});
	expect(provider.requests[0]?.summary).toBe("short");
	expect(await handle.result).toMatchObject({
		conversation: { summary: "short" },
	});
	await runner.close();
});
it("pairs failed turns for compactor and stream errors and emits one terminal event", async () => {
	for (const where of ["context", "before", "after"]) {
		const error = new Error("bad");
		const provider = createMockProvider([
			where === "before" ? { error } : { text: "partial", errorAfter: error },
		]);
		const runner = createRunner({
			provider,
			env: createMemoryEnvironment(),
			compactor:
				where === "context"
					? {
							async maybeCompact() {
								throw error;
							},
						}
					: undefined,
		});
		const handle = runner.run({ prompt: "go" });
		const events = await drain(handle);
		expect(events.at(-2)).toMatchObject({
			type: "turn.completed",
			finishReason: "error",
		});
		expect(
			events.filter((e) => e.type.startsWith("run.")).map((e) => e.type),
		).toEqual(["run.started", "run.failed"]);
		expect(await handle.result).toMatchObject({
			status: "failed",
			error: { cause: error },
		});
		await runner.close();
	}
});
it("enforces maxTurns", async () => {
	const runner = createRunner({
		provider: createMockProvider([{ toolCalls: [call("a", "x")] }]),
		env: createMemoryEnvironment(),
	});
	expect(await runner.run({ prompt: "go", maxTurns: 1 }).result).toMatchObject({
		status: "failed",
		error: { code: "INVALID_STATE", details: { maxTurns: 1, turns: 1 } },
	});
	await runner.close();
});
it("rejects preflight without events or unhandled rejections, even with a delayed result reader", async () => {
	const provider = createMockProvider([]);
	const runner = createRunner({ provider, env: createMemoryEnvironment() });
	for (const input of [
		{},
		{ prompt: "  " },
		{ prompt: [] },
		{
			prompt: [{ type: "image" as const, mediaId: "", mimeType: "image/png" }],
			conversation: { messages: [] },
		},
		{ prompt: "go", allowedTools: ["missing"] },
		{
			conversation: {
				messages: [
					{
						role: "user" as const,
						content: [{ type: "image" as const, mimeType: "png", mediaId: "" }],
					},
				],
			},
		},
	]) {
		const handle = runner.run(input);
		expect(await drain(handle)).toEqual([]);
		await wait(5);
		await expect(handle.result).rejects.toBeInstanceOf(DagentError);
	}
	expect(provider.requests).toEqual([]);
	await runner.close();
	const closed = runner.run({ prompt: "go" });
	expect(await drain(closed)).toEqual([]);
	await wait(5);
	await expect(closed.result).rejects.toMatchObject({ code: "INVALID_STATE" });
});
it("cancels a provider on consumer break and releases backpressure", async () => {
	const provider = createMockProvider([
		{
			events: Array.from({ length: 100 }, () => ({
				type: "text_delta",
				delta: "x",
			})),
		},
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		eventChannelCapacity: 1,
	});
	const handle = runner.run({ prompt: "go" });
	for await (const event of handle.events)
		if (event.type === "model.delta") break;
	expect(provider.requests[0]?.signal?.aborted).toBe(true);
	expect(await handle.result).toMatchObject({ status: "aborted" });
	await runner.close();
});
it("cancels a turn blocked on its start without running it or emitting a completion", async () => {
	const provider = createMockProvider([{ text: "x" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		eventChannelCapacity: 1,
	});
	const handle = runner.run({ prompt: "go" });
	// Let preflight finish and fill the only slot with run.started.
	await wait(0);
	await runner.close();
	expect(await handle.result).toMatchObject({ status: "aborted", turns: 0 });
	expect(provider.requests).toHaveLength(0);
	expect((await drain(handle)).map((e) => e.type)).toEqual([
		"run.started",
		"run.aborted",
	]);
});

it("flushes an admitted turn's completion through a full channel on abort", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const provider = createMockProvider([]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		eventChannelCapacity: 1,
		compactor: {
			async maybeCompact({ conversation }) {
				started.resolve();
				await release.promise;
				return { conversation, compactedMessageCount: 0 };
			},
		},
	});
	const handle = runner.run({ prompt: "go" });
	const reader = handle.events[Symbol.asyncIterator]();
	expect(await reader.next()).toMatchObject({ value: { type: "run.started" } });
	await started.promise;
	handle.abort("stop");
	release.resolve();
	expect(await handle.result).toMatchObject({ status: "aborted", turns: 1 });
	expect(provider.requests).toHaveLength(0);
	expect(await reader.next()).toMatchObject({
		value: { type: "turn.started", turn: 1 },
	});
	expect(await reader.next()).toMatchObject({
		value: { type: "turn.completed", turn: 1, finishReason: "aborted" },
	});
	expect(await reader.next()).toMatchObject({ value: { type: "run.aborted" } });
	expect((await reader.next()).done).toBe(true);
	await runner.close();
});

it("only completes tools whose start entered the full channel before cancellation", async () => {
	const ready = Promise.withResolvers<void>();
	const executed: string[] = [];
	const tool = action("read", true, async ({ signal, toolCallId }) => {
		executed.push(toolCallId);
		ready.resolve();
		await new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
	});
	const provider = createMockProvider([
		{ toolCalls: [call("a", "read"), call("b", "read")] },
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: [tool],
		eventChannelCapacity: 1,
	});
	const handle = runner.run({ prompt: "go" });
	const reader = handle.events[Symbol.asyncIterator]();
	for (const type of ["run.started", "turn.started", "turn.completed"])
		expect(await reader.next()).toMatchObject({ value: { type } });
	await ready.promise;
	await runner.close();
	expect(await handle.result).toMatchObject({ status: "aborted" });
	expect(executed).toEqual(["a"]);
	expect(await reader.next()).toMatchObject({
		value: { type: "tool.started", toolCallId: "a" },
	});
	expect(await reader.next()).toMatchObject({
		value: { type: "tool.completed", toolCallId: "a", isError: true },
	});
	expect(await reader.next()).toMatchObject({ value: { type: "run.aborted" } });
	expect((await reader.next()).done).toBe(true);
});
it("tracks preflight synchronously and disposes after slow loading, aggregating failures once", async () => {
	const started = Promise.withResolvers<void>(),
		gate = Promise.withResolvers<void>();
	const order: string[] = [];
	const env = createMemoryEnvironment(
		{},
		{
			dispose() {
				order.push("env");
				throw new Error("env");
			},
		},
	);
	const runner = createRunner({
		env,
		provider: createMockProvider([]),
		toolProviders: [
			{
				id: "lazy",
				async loadTools() {
					started.resolve();
					await gate.promise;
					order.push("loaded");
					return [];
				},
				async dispose() {
					order.push("tools");
					throw new Error("tools");
				},
			},
		],
	});
	const handle = runner.run({ prompt: "go" });
	const close = runner.close();
	expect(runner[Symbol.asyncDispose]()).toBe(close);
	await started.promise;
	expect(order).toEqual([]);
	gate.resolve();
	await expect(close).rejects.toBeInstanceOf(AggregateError);
	expect(order).toEqual(["loaded", "tools", "env"]);
	expect(await drain(handle)).toEqual([]);
	await expect(handle.result).rejects.toMatchObject({ code: "INVALID_STATE" });
});
it("forwards return before the first read while the producer is blocked", async () => {
	const runner = createRunner({
		provider: createMockProvider([{ text: "x" }]),
		env: createMemoryEnvironment(),
		eventChannelCapacity: 1,
	});
	const handle = runner.run({ prompt: "go" });
	await wait(5);
	await handle.events[Symbol.asyncIterator]().return?.();
	expect(await handle.result).toMatchObject({ status: "aborted" });
	await runner.close();
});
it("closes only after an active tool finishes its abort cleanup", async () => {
	const ready = Promise.withResolvers<void>();
	const trace: string[] = [];
	const tool = action("wait", false, async ({ signal }) => {
		ready.resolve();
		await new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		await wait(5);
		trace.push("tool");
	});
	const env = createMemoryEnvironment(
		{},
		{
			dispose() {
				trace.push("env");
			},
		},
	);
	const runner = createRunner({
		env,
		provider: createMockProvider([{ toolCalls: [call("w", "wait")] }]),
		tools: [tool],
	});
	const handle = runner.run({ prompt: "go" });
	await ready.promise;
	await runner.close();
	expect(trace).toEqual(["tool", "env"]);
	expect(await handle.result).toMatchObject({ status: "aborted" });
	expect((await drain(handle)).at(-2)).toMatchObject({
		type: "tool.completed",
		isError: true,
	});
});
it("appends text and validated parts without rewriting history or cloning tool schemas", async () => {
	const tool = action("read", true, async () => undefined);
	const registry = new ToolRegistry();
	registry.register(tool);
	const provider = createMockProvider([{ text: "ok" }, { text: "ok" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: registry,
	});
	const history = {
		role: "user",
		content: [{ type: "text", text: "old" }],
	} as const;
	const conversation = {
		messages: Object.freeze([history]),
		summary: "previous",
	};
	const image = { type: "image", mediaId: "m", mimeType: "image/png" } as const;
	for (const prompt of ["new", [image]]) {
		const handle = runner.run({ conversation, prompt });
		expect(await handle.result).toMatchObject({ status: "completed" });
		const request = provider.requests.at(-1);
		expect(request?.tools?.[0]?.parameters).toBe(tool.inputSchema);
		expect(request?.summary).toBe("previous");
		expect(request?.messages).toEqual([
			history,
			{
				role: "user",
				content:
					typeof prompt === "string"
						? [{ type: "text", text: prompt }]
						: prompt,
			},
		]);
		expect(conversation.messages).toEqual([history]);
	}
	await runner.close();
});

it("accepts early steering in FIFO order and rejects invalid, full, cancelled and closed queues", async () => {
	const provider = createMockProvider([{ text: "ok" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		maxSteeringQueueSize: 2,
	});
	const handle = runner.run({ prompt: "start" });
	for (const invalid of [
		"  ",
		[],
		[{ type: "text" as const, text: " " }],
		[{ type: "image" as const, mediaId: "", mimeType: "image/png" }],
	])
		expect(() => handle.steer(invalid)).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	const part = { type: "text" as const, text: "second" };
	handle.steer("first");
	handle.steer([part]);
	part.text = "changed";
	expect(() => handle.steer("full")).toThrow(
		expect.objectContaining({ code: "INVALID_STATE" }),
	);
	const events = await drain(handle);
	expect(events[1]).toMatchObject({ type: "steering.drained", count: 2 });
	expect(provider.requests[0]?.messages.map((m) => m.content[0])).toEqual(
		["start", "first", "second"].map((text) => ({ type: "text", text })),
	);
	expect(() => handle.steer("late")).toThrow(
		expect.objectContaining({ code: "INVALID_STATE" }),
	);
	const cancelled = runner.run({ prompt: "cancel" });
	cancelled.abort();
	expect(() => cancelled.steer("late")).toThrow(
		expect.objectContaining({ code: "INVALID_STATE" }),
	);
	await expect(cancelled.result).rejects.toMatchObject({ code: "ABORTED" });
	await runner.close();
	const closed = runner.run({ prompt: "closed" });
	expect(() => closed.steer("late")).toThrow(
		expect.objectContaining({ code: "INVALID_STATE" }),
	);
	await expect(closed.result).rejects.toMatchObject({ code: "INVALID_STATE" });
});

it.each([1, 2])(
	"drains steering queued while streaming pure text with maxTurns=%i",
	async (maxTurns) => {
		const ready = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const mock = createMockProvider([{ text: "first" }, { text: "second" }]);
		const provider: typeof mock = {
			...mock,
			async *stream(input) {
				for await (const event of mock.stream(input)) {
					yield event;
					if (event.type === "text_delta" && event.delta === "first") {
						ready.resolve();
						await gate.promise;
					}
				}
			},
		};
		const runner = createRunner({
			provider,
			env: createMemoryEnvironment(),
			maxTurns,
		});
		const handle = runner.run({ prompt: "go" });
		await ready.promise;
		handle.steer("follow up");
		gate.resolve();
		const events = await drain(handle);
		expect(events.filter((e) => e.type === "steering.drained")).toMatchObject([
			{ count: 1, turn: 1 },
		]);
		expect(mock.requests).toHaveLength(maxTurns);
		if (maxTurns === 1) {
			expect(await handle.result).toMatchObject({
				status: "failed",
				error: { code: "INVALID_STATE", details: { maxTurns, turns: 1 } },
			});
		} else {
			expect(await handle.result).toMatchObject({
				status: "completed",
				text: "second",
				turns: 2,
			});
			expect(mock.requests[1]?.messages.slice(-2)).toMatchObject([
				{ role: "assistant", content: [{ text: "first" }] },
				{ role: "user", content: [{ text: "follow up" }] },
			]);
		}
		await runner.close();
	},
);

it("runs at most eight default parallel tools and preserves the exclusive barrier and result order", async () => {
	const gate = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	let running = 0,
		peak = 0;
	const trace: string[] = [];
	const read = action("read", true, async ({ toolCallId }) => {
		peak = Math.max(peak, ++running);
		if (running === 8) ready.resolve();
		await gate.promise;
		trace.push(toolCallId);
		running--;
	});
	const write = action("write", false, async () => {
		trace.push(`write ${running}`);
	});
	const calls = [
		...Array.from({ length: 10 }, (_, i) => call(String(i), "read")),
		call("w", "write"),
		call("tail", "read"),
	];
	const provider = createMockProvider([{ toolCalls: calls }, { text: "ok" }]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: [read, write],
	});
	const handle = runner.run({ prompt: "read" });
	await ready.promise;
	expect(running).toBe(8);
	gate.resolve();
	expect(await handle.result).toMatchObject({ status: "completed" });
	expect(peak).toBe(8);
	expect(trace.slice(-2)).toEqual(["write 0", "tail"]);
	expect(
		provider.requests[1]?.messages
			.filter((m) => m.role === "tool")
			.map((m) => m.toolCallId),
	).toEqual(calls.map((c) => c.id));
	await runner.close();
});

it("rejects duplicate model IDs and invalid direct batch IDs before approval or execution", async () => {
	const calls = [call("same", "write"), call("same", "write")];
	const execute = vi.fn(async () => undefined);
	const evaluate = vi.fn(() => true);
	const tool = action("write", false, execute);
	const env = createMemoryEnvironment();
	const runner = createRunner({
		provider: createMockProvider([{ toolCalls: calls }]),
		env,
		tools: [tool],
		approvalPolicy: { evaluate },
	});
	const handle = runner.run({ prompt: "go" });
	expect(await handle.result).toMatchObject({
		status: "failed",
		error: { code: "PROVIDER_STREAM", message: "Duplicate tool call ID" },
	});
	expect((await drain(handle)).map((e) => e.type)).toEqual([
		"run.started",
		"turn.started",
		"turn.completed",
		"run.failed",
	]);
	for (const toolCalls of [calls, [call("", "write")]])
		await expect(
			executeToolBatch({
				toolCalls,
				toolsSnapshot: new Map([[tool.name, tool]]),
				runId: "r",
				turn: 1,
				env,
				approvalPolicy: { evaluate },
				emit: async () => undefined,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
	expect(execute).not.toHaveBeenCalled();
	expect(evaluate).not.toHaveBeenCalled();
	await runner.close();
});

it("rejects invalid static limits on construction and per-run limits in preflight", async () => {
	const config = {
		provider: createMockProvider([]),
		env: createMemoryEnvironment(),
	};
	for (const limits of [
		{ maxTurns: 0 },
		{ maxToolConcurrency: 1.5 },
		{ maxSteeringQueueSize: -1 },
		{ eventChannelCapacity: Infinity },
	])
		expect(() => createRunner({ ...config, ...limits })).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	const runner = createRunner(config);
	const handle = runner.run({ prompt: "go", maxTurns: 0 });
	await expect(handle.result).rejects.toMatchObject({
		code: "INVALID_ARGUMENT",
	});
	expect(await drain(handle)).toEqual([]);
	await runner.close();
});
