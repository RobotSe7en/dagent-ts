import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
	type ChangeBatch,
	createMediaService,
	createRunner,
	createUiTools,
	createWorkspaceTools,
	defineTool,
	type InterruptResolution,
	ResponsesProvider,
	type RunCheckpoint,
	type RunHandle,
	type RunInput,
	type UiAnswer,
	type UiPrompt,
	validateUiAnswer,
} from "../src/index.js";
import {
	createMemoryEnvironment,
	createMockProvider,
} from "../src/testing/index.js";
import { call, drain } from "./runtime-helpers.js";

const question = { title: "Pick", message: "Choose a value" };
const options = [
	{ value: "a", label: "A" },
	{ value: "b", label: "B" },
];
const write = (id: string) =>
	call(id, "write_file", { path: id, content: "done" });
async function paused(handle: RunHandle) {
	const events = await drain(handle);
	const outcome = await handle.result;
	if (outcome.status !== "paused" || !outcome.checkpoint.pendingBatch)
		throw new Error(`Expected pause, got ${outcome.status}`);
	expect(events.slice(-2)).toMatchObject([
		{
			type: "interrupt.requested",
			interrupts: outcome.interrupts,
			turn: outcome.checkpoint.turn,
		},
		{ type: "run.paused", outcome },
	]);
	expect(() => handle.steer("late")).toThrow(
		expect.objectContaining({ code: "INVALID_STATE" }),
	);
	return {
		events,
		checkpoint: outcome.checkpoint,
		batch: outcome.checkpoint.pendingBatch,
	};
}
function approvals(
	checkpoint: RunCheckpoint,
	denied?: string,
): InterruptResolution[] {
	return (checkpoint.pendingBatch?.pendingInterrupts ?? []).map((request) => {
		if (request.kind !== "approval") throw new Error("Expected approval");
		return {
			kind: "approval",
			id: request.approval.id,
			approved: request.approval.toolCallId !== denied,
			reason: "blocked",
		};
	});
}
function answer(
	checkpoint: RunCheckpoint,
	value: UiAnswer,
): InterruptResolution {
	const request = checkpoint.pendingBatch?.pendingInterrupts[0];
	if (request?.kind !== "ui") throw new Error("Expected UI request");
	return { kind: "ui", id: request.prompt.id, answer: value };
}

it("keeps denials and UI answers across repeated pauses, reapproves only unstarted writes and counts usage once", async () => {
	const env = createMemoryEnvironment();
	const writes = vi.spyOn(env, "writeFile");
	const firstUsage = {
		inputTokens: 4,
		outputTokens: 2,
		totalTokens: 6,
		cachedInputTokens: 2,
		cacheCreationInputTokens: 0,
		reasoningTokens: 1,
	};
	const lastUsage = {
		inputTokens: 3,
		outputTokens: 1,
		totalTokens: 4,
		cacheCreationInputTokens: 2,
	};
	const provider = createMockProvider([
		{
			reasoning: "plan",
			toolCalls: [
				write("w1"),
				call("u", "ui_text", question),
				write("w2"),
				write("w3"),
			],
			usage: firstUsage,
		},
		{ text: "ok", usage: lastUsage },
	]);
	const commits: ChangeBatch[] = [];
	const runner = createRunner({
		env,
		provider,
		tools: [...createWorkspaceTools(), ...createUiTools()],
		persistence: {
			async commit(batch) {
				commits.push(batch);
			},
		},
		approvalPolicy: {
			async evaluate({ tool, runId, turn, signal }) {
				expect(runId).toBe("run");
				expect(turn).toBe(1);
				expect(signal.aborted).toBe(false);
				return {
					requiresApproval: tool.name === "write_file",
					reason: "writes",
				};
			},
		},
	});
	const first = await paused(
		runner.run({ runId: "run", prompt: "go", maxTurns: 2 }),
	);
	expect(first.events.map((e) => e.type)).not.toContain("tool.started");
	expect(writes).not.toHaveBeenCalled();
	expect(first.batch.pendingInterrupts).toMatchObject(
		["w1", "w2", "w3"].map((toolCallId) => ({
			approval: { toolCallId, reason: "writes" },
		})),
	);
	expect(first.batch.assistantMessage.content).toEqual([
		{ type: "reasoning", text: "plan" },
	]);
	expect(first.checkpoint.conversation.messages).toHaveLength(1);
	expect(first.checkpoint.usage).toStrictEqual(firstUsage);
	const decisions = approvals(first.checkpoint, "w3");
	const second = await paused(
		runner.run({
			checkpoint: first.checkpoint,
			resolutions: [...decisions].reverse(),
		}),
	);
	expect(writes).toHaveBeenCalledTimes(1);
	expect(second.batch.completedResults).toMatchObject([
		{ toolCallId: "w1", isError: false },
		{
			toolCallId: "w3",
			isError: true,
			content: [{ text: expect.stringContaining("blocked") }],
		},
	]);
	expect(
		second.events.filter(
			(e) => e.type === "tool.completed" && e.toolCallId === "w3",
		),
	).toMatchObject([{ durationMs: 0, isError: true }]);
	expect(
		second.events
			.filter((e) => e.type === "tool.started")
			.map((e) => e.toolCallId),
	).toEqual(["w3", "w1"]);
	const ui = { prompt: vi.fn() };
	const third = await paused(
		runner.run({
			checkpoint: second.checkpoint,
			ui,
			resolutions: [
				answer(second.checkpoint, { kind: "text", value: "answer" }),
			],
		}),
	);
	expect(ui.prompt).not.toHaveBeenCalled();
	expect(third.batch.completedResults.map((r) => r.toolCallId)).toEqual([
		"w1",
		"u",
		"w3",
	]);
	expect(third.events.filter((e) => e.type === "tool.completed")).toMatchObject(
		[{ toolCallId: "u", durationMs: 0, isError: false }],
	);
	expect(third.batch.pendingInterrupts).toMatchObject([
		{ approval: { toolCallId: "w2" } },
	]);
	const fresh = approvals(third.checkpoint);
	expect(fresh[0]?.id).not.toBe(decisions[1]?.id);
	const handle = runner.run({
		checkpoint: third.checkpoint,
		resolutions: fresh,
		maxTurns: 2,
	});
	expect(handle.runId).toBe("run");
	const events = await drain(handle);
	expect(events.filter((e) => e.type === "turn.started")).toMatchObject([
		{ turn: 2 },
	]);
	expect(events.filter((e) => e.type === "tool.started")).toMatchObject([
		{ toolCallId: "w2" },
	]);
	expect(await handle.result).toMatchObject({
		status: "completed",
		turns: 2,
		usage: {
			inputTokens: 7,
			outputTokens: 3,
			totalTokens: 10,
			cachedInputTokens: 2,
			cacheCreationInputTokens: 2,
			reasoningTokens: 1,
		},
	});
	expect(writes.mock.calls.map(([path]) => path)).toEqual(["w1", "w2"]);
	expect(provider.requests).toHaveLength(2);
	const messages = provider.requests[1]?.messages;
	expect(
		messages?.filter((m) => m.role === "tool").map((m) => m.toolCallId),
	).toEqual(["w1", "u", "w2", "w3"]);
	expect(messages?.[3]).toMatchObject({
		content: [{ text: JSON.stringify({ kind: "text", value: "answer" }) }],
	});
	expect(commits.map((b) => b.turn)).toEqual([1, 1, 1, 1, 2]);
	expect(commits.map((b) => b.usageDelta)).toStrictEqual([
		firstUsage,
		undefined,
		undefined,
		undefined,
		lastUsage,
	]);
	expect(commits.map((b) => b.appendedMessages.length)).toEqual([
		1, 0, 0, 5, 1,
	]);
	expect(commits.slice(0, 3).map((b) => b.checkpoint)).toEqual([
		first.checkpoint,
		second.checkpoint,
		third.checkpoint,
	]);
	expect(commits[3]?.checkpoint?.conversation.messages).toEqual(messages);
	expect(commits[3]?.checkpoint).not.toHaveProperty("pendingBatch");
	await runner.close();
});

it("does not start an earlier unguarded write when a later call requires approval", async () => {
	const env = createMemoryEnvironment();
	const writes = vi.spyOn(env, "writeFile");
	const needsApproval = vi.fn(({ limit }: { limit: number }) => limit > 1);
	const guarded = defineTool({
		name: "guarded",
		description: "guarded",
		schema: z.object({ limit: z.number().default(2) }),
		needsApproval,
		async execute() {
			return { content: [] };
		},
	});
	const policy = vi.fn(() => false);
	const runner = createRunner({
		env,
		tools: [...createWorkspaceTools(), guarded],
		provider: createMockProvider([
			{
				toolCalls: [
					write("free"),
					call("bad", "guarded", { limit: "bad" }),
					call("missing", "missing"),
					call("later", "guarded", {}),
				],
			},
			{ text: "done" },
		]),
		approvalPolicy: { evaluate: policy },
	});
	const { checkpoint, batch } = await paused(runner.run({ prompt: "go" }));
	expect(batch.pendingInterrupts).toMatchObject([
		{ approval: { toolCallId: "later" } },
	]);
	expect(writes).not.toHaveBeenCalled();
	expect(policy).toHaveBeenCalledTimes(2);
	policy.mockClear();
	const result = await runner.run({
		checkpoint,
		resolutions: approvals(checkpoint),
	}).result;
	expect(result.status).toBe("completed");
	expect(needsApproval).toHaveBeenCalledOnce();
	expect(policy).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ toolCall: write("free") }),
	);
	expect(writes).toHaveBeenCalledOnce();
	if (result.status === "completed")
		expect(
			result.conversation.messages
				.filter((m) => m.role === "tool")
				.map((m) => m.isError),
		).toEqual([false, true, true, false]);
	await runner.close();
});

it("keeps a tool's approval requirement without attaching a non-requesting policy's reason", async () => {
	const evaluate = vi
		.fn()
		.mockReturnValueOnce(null)
		.mockReturnValueOnce({ requiresApproval: false, reason: "allowed" });
	const runner = createRunner({
		provider: createMockProvider([{ toolCalls: [write("a"), write("b")] }]),
		env: createMemoryEnvironment(),
		tools: createWorkspaceTools().map((tool) => ({
			...tool,
			needsApproval: true,
		})),
		approvalPolicy: { evaluate },
	});
	const { batch } = await paused(runner.run({ prompt: "go" }));
	expect(batch.pendingInterrupts).toHaveLength(2);
	for (const item of batch.pendingInterrupts)
		expect(item).not.toHaveProperty("approval.reason");
	await runner.close();
});

it("aborts the entire scan when policy evaluation fails", async () => {
	const env = createMemoryEnvironment();
	const writes = vi.spyOn(env, "writeFile");
	const cause = new Error("policy unavailable");
	const runner = createRunner({
		env,
		tools: createWorkspaceTools(),
		provider: createMockProvider([{ toolCalls: [write("a"), write("b")] }]),
		approvalPolicy: {
			async evaluate({ toolCall }) {
				if (toolCall.id === "b") throw cause;
				return false;
			},
		},
	});
	const handle = runner.run({ prompt: "go" });
	expect(await handle.result).toMatchObject({
		status: "failed",
		error: { cause },
	});
	expect(writes).not.toHaveBeenCalled();
	expect((await drain(handle)).map((e) => e.type)).not.toContain(
		"tool.started",
	);
	await runner.close();
});

const uiCalls = [
	call("c", "ui_confirm", { ...question, defaultValue: true }),
	call("t", "ui_text", { ...question, placeholder: "here" }),
	call("s", "ui_select", { ...question, options, multiple: true }),
];
const answers: UiAnswer[] = [
	{ kind: "confirm", value: false },
	{ kind: "text", value: "", cancelled: true },
	{ kind: "select", value: ["b", "a"] },
];

it("runs all UI tools in process with the run channel and signal", async () => {
	const prompts: UiPrompt[] = [];
	const provider = createMockProvider([
		{ toolCalls: uiCalls },
		{ text: "done" },
	]);
	const defaultUi = { prompt: vi.fn() };
	const runner = createRunner({
		env: createMemoryEnvironment(),
		provider,
		ui: defaultUi,
		tools: createUiTools(),
	});
	const handle = runner.run({
		prompt: "go",
		ui: {
			async prompt(prompt, signal) {
				expect(signal).toBe(provider.requests[0]?.signal);
				prompts.push(prompt);
				const response = answers.find((a) => a.kind === prompt.kind);
				if (!response) throw new Error("Unexpected question");
				return response;
			},
		},
	});
	expect(await handle.result).toMatchObject({ status: "completed" });
	expect(defaultUi.prompt).not.toHaveBeenCalled();
	expect(prompts).toMatchObject([
		{ kind: "confirm", defaultValue: true },
		{ kind: "text", placeholder: "here" },
		{ kind: "select", multiple: true, options },
	]);
	expect(provider.requests[1]?.messages.slice(2)).toEqual(
		answers.map((item, index) => ({
			role: "tool",
			toolName: uiCalls[index]?.name,
			toolCallId: uiCalls[index]?.id,
			isError: false,
			content: [{ type: "text", text: JSON.stringify(item) }],
		})),
	);
	await runner.close();
});

it("round-trips three headless questions across new runners with no replay of earlier results", async () => {
	const env = createMemoryEnvironment({ f: "first\nsecond" });
	const reads = vi.spyOn(env, "readFile");
	const provider = createMockProvider([
		{
			toolCalls: [call("r", "read_file", { path: "f", limit: 1 }), ...uiCalls],
		},
		{ text: "ok" },
	]);
	let input: RunInput = { prompt: "go", runId: "r" };
	const ids = new Set<string>();
	for (const [index, value] of answers.entries()) {
		const runner = createRunner({
			env,
			provider,
			tools: [...createWorkspaceTools(), ...createUiTools()],
		});
		const { events, checkpoint, batch } = await paused(runner.run(input));
		expect(
			events.filter((e) => e.type === "tool.started").map((e) => e.toolCallId),
		).toEqual([index === 0 ? "r" : uiCalls[index - 1]?.id]);
		expect(batch.completedResults).toHaveLength(index + 1);
		expect(batch.pendingInterrupts).toMatchObject([
			{ kind: "ui", prompt: { kind: value.kind } },
		]);
		const resolution = answer(checkpoint, value);
		ids.add(resolution.id);
		const json = JSON.stringify(checkpoint);
		await runner.close();
		input = { checkpoint: JSON.parse(json), resolutions: [resolution] };
	}
	expect(ids.size).toBe(3);
	const last = createRunner({ env, provider, tools: createUiTools() });
	expect(await last.run(input).result).toMatchObject({
		status: "completed",
		runId: "r",
		turns: 2,
	});
	expect(reads).toHaveBeenCalledOnce();
	expect(provider.requests).toHaveLength(2);
	expect(provider.requests[1]?.messages.slice(2)).toMatchObject([
		{ toolCallId: "r", cursor: { offset: 2, limit: 1 } },
		...answers.map((a) => ({
			isError: false,
			content: [{ text: JSON.stringify(a) }],
		})),
	]);
	await last.close();
});

it("rejects incomplete, duplicate, stale and incompatible resume inputs before starting", async () => {
	const provider = createMockProvider([
		{ toolCalls: [write("a"), write("b")] },
	]);
	const runner = createRunner({
		env: createMemoryEnvironment(),
		provider,
		tools: createWorkspaceTools(),
		approvalPolicy: { evaluate: () => true },
	});
	const { checkpoint } = await paused(runner.run({ prompt: "go" }));
	const resolutions = approvals(checkpoint);
	const [one, two] = resolutions;
	if (!one || !two) throw new Error("Expected two approvals");
	const valid = { checkpoint, resolutions };
	const bad: RunInput[] = [
		{ checkpoint },
		{ ...valid, conversation: { messages: [] } },
		{ ...valid, prompt: "conflict" },
		{ ...valid, runId: "other" },
		{ prompt: "go", runId: "" },
		{ ...valid, checkpoint: { ...checkpoint, runId: "  " } },
		{ ...valid, checkpoint: { ...checkpoint, runId: 42 as unknown as string } },
		{ prompt: "go", resolutions: [] },
		{ ...valid, resolutions: [one] },
		{ ...valid, resolutions: [one, one] },
		{ ...valid, resolutions: [one, two, two] },
		{ ...valid, resolutions: [one, { ...two, id: "other" }] },
		{
			...valid,
			resolutions: [
				one,
				{ kind: "ui", id: two.id, answer: { kind: "text", value: "x" } },
			],
		},
		{ ...valid, checkpoint: { ...checkpoint, turn: 2 } },
		{ ...valid, checkpoint: { ...checkpoint, pendingBatch: undefined } },
	];
	for (const input of bad) {
		const handle = runner.run(input);
		expect(handle.runId).toMatch(/\S/);
		expect(await drain(handle)).toEqual([]);
		await expect(handle.result).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
		expect(() => handle.steer("closed")).toThrow(
			expect.objectContaining({ code: "INVALID_STATE" }),
		);
	}
	const denied = runner.run({ ...valid, allowedTools: [] });
	expect(await drain(denied)).toEqual([]);
	await expect(denied.result).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
	expect(provider.requests).toHaveLength(1);
	await runner.close();
});

it("rejects malformed live UI answers before formatting, including cancelled selections", () => {
	const prompt = { ...question, id: "q" };
	for (const kind of ["text", "confirm", "select"] as const) {
		for (const raw of [
			null,
			{ kind, value: 123 },
			{ kind, value: "a", cancelled: 1 },
		])
			expect(() => validateUiAnswer({ ...prompt, kind, options }, raw)).toThrow(
				expect.objectContaining({ code: "INVALID_ARGUMENT" }),
			);
	}
	expect(() =>
		validateUiAnswer(
			{ ...prompt, kind: "select", multiple: true, options },
			{ kind: "select", value: "a", cancelled: true },
		),
	).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
});

it("uses the same answer checks for live tools and external resumes", async () => {
	const provider = createMockProvider([
		{ toolCalls: [call("s", "ui_select", { ...question, options })] },
		{ text: "done" },
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		tools: createUiTools(),
	});
	const { checkpoint } = await paused(runner.run({ prompt: "go" }));
	const invalid: UiAnswer[] = [
		{ kind: "confirm", value: true },
		{ kind: "select", value: "absent" },
		{ kind: "select", value: ["a"] },
		{ kind: "select", value: ["a"], cancelled: true },
	];
	for (const item of invalid) {
		const handle = runner.run({
			checkpoint,
			resolutions: [answer(checkpoint, item)],
		});
		expect(await drain(handle)).toEqual([]);
		await expect(handle.result).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
	}
	const cancelled: UiAnswer = { kind: "select", value: "", cancelled: true };
	expect(
		await runner.run({
			checkpoint,
			resolutions: [answer(checkpoint, cancelled)],
		}).result,
	).toMatchObject({ status: "completed" });
	expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
		isError: false,
		content: [{ text: JSON.stringify(cancelled) }],
	});
	await runner.close();

	const live = createMockProvider([
		{
			toolCalls: [
				call("s", "ui_select", { ...question, options, multiple: true }),
			],
		},
		{ text: "ok" },
	]);
	const invalidUi = createRunner({
		env: createMemoryEnvironment(),
		provider: live,
		tools: createUiTools(),
		ui: {
			async prompt() {
				return { kind: "select", value: ["a", "a"] };
			},
		},
	});
	expect(await invalidUi.run({ prompt: "go" }).result).toMatchObject({
		status: "completed",
	});
	expect(live.requests[1]?.messages.at(-1)).toMatchObject({ isError: true });
	await invalidUi.close();
});

it("cancels an active UI channel and pairs its admitted start", async () => {
	const ready = Promise.withResolvers<void>();
	const runner = createRunner({
		env: createMemoryEnvironment(),
		provider: createMockProvider([{ toolCalls: uiCalls }]),
		tools: createUiTools(),
		ui: {
			prompt(_, signal) {
				ready.resolve();
				return new Promise((_, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					}),
				);
			},
		},
	});
	const handle = runner.run({ prompt: "go" });
	await ready.promise;
	handle.abort("stop");
	expect(await handle.result).toMatchObject({
		status: "aborted",
		reason: "stop",
	});
	expect((await drain(handle)).slice(-3)).toMatchObject([
		{ type: "tool.started" },
		{ type: "tool.completed", isError: true },
		{ type: "run.aborted" },
	]);
	await runner.close();
});

it("finishes a pending last turn before enforcing the model budget and drains steering after the group", async () => {
	const provider = createMockProvider([
		{ toolCalls: [call("q", "ui_confirm", question)] },
	]);
	const runner = createRunner({
		env: createMemoryEnvironment(),
		provider,
		tools: createUiTools(),
		maxTurns: 1,
	});
	const { checkpoint } = await paused(runner.run({ prompt: "go" }));
	const handle = runner.run({
		checkpoint,
		resolutions: [answer(checkpoint, { kind: "confirm", value: true })],
	});
	handle.steer("after");
	const events = await drain(handle);
	expect(events.map((e) => e.type)).toEqual([
		"run.started",
		"tool.started",
		"tool.completed",
		"steering.drained",
		"run.failed",
	]);
	expect(await handle.result).toMatchObject({
		status: "failed",
		turns: 1,
		error: { code: "INVALID_STATE", details: { maxTurns: 1, turns: 1 } },
		conversation: {
			messages: [
				{ role: "user" },
				{ role: "assistant" },
				{ role: "tool" },
				{ role: "user", content: [{ text: "after" }] },
			],
		},
	});
	expect(provider.requests).toHaveLength(1);
	await runner.close();
});

it.each([
	"callModel",
	"executeToolCalls",
	"commitTurn",
	"complete",
	"ignoreSecondPause",
])("blocks %s while a custom loop has an unresolved batch", async (action) => {
	const tools = createUiTools();
	const source = createRunner({
		env: createMemoryEnvironment(),
		tools,
		provider: createMockProvider([{ toolCalls: uiCalls }]),
	});
	const { checkpoint } = await paused(source.run({ prompt: "go" }));
	await source.close();
	const commit = vi.fn(async () => undefined);
	const provider = createMockProvider([{ text: "unexpected" }]);
	const runner = createRunner({
		env: createMemoryEnvironment(),
		tools,
		provider,
		persistence: { commit },
		loop: {
			async run(ctx) {
				if (action === "callModel") await ctx.callModel();
				if (action === "executeToolCalls")
					await ctx.executeToolCalls({
						role: "assistant",
						content: [],
						toolCalls: [write("bypass")],
					});
				if (action === "commitTurn") await ctx.commitTurn();
				if (action === "ignoreSecondPause") {
					const resuming = ctx.resumePendingBatch();
					await expect(ctx.commitTurn()).rejects.toMatchObject({
						code: "INVALID_STATE",
					});
					await resuming;
				}
				return { status: "completed", text: "ignored" };
			},
		},
	});
	const handle = runner.run({
		checkpoint,
		resolutions: [answer(checkpoint, { kind: "confirm", value: true })],
	});
	expect(await handle.result).toMatchObject({
		status: "failed",
		error: { code: "INVALID_STATE" },
	});
	expect((await drain(handle)).map((event) => event.type)).toEqual([
		"run.started",
		...(action === "ignoreSecondPause"
			? ["tool.started", "tool.completed"]
			: []),
		"run.failed",
	]);
	expect(commit).not.toHaveBeenCalled();
	expect(provider.requests).toHaveLength(0);
	await runner.close();
});

it("round-trips pending tool images and reasoning through a fresh Responses runner without executing twice", async () => {
	const data = Buffer.from("47494638396102000200000000", "hex");
	const url = `data:image/gif;base64,${data.toString("base64")}`;
	const tools = [
		...createWorkspaceTools({ readOnly: true }),
		...createUiTools(),
	];
	const media = createMediaService();
	const image = await media.register(data);
	const another = await media.register(
		Buffer.from("47494638396101000100000000", "hex"),
	);
	const exportBlobs = vi.spyOn(media, "exportBlobs");
	const commits: ChangeBatch[] = [];
	const first = createRunner({
		tools,
		env: createMemoryEnvironment({ "i.gif": data }),
		media,
		provider: createMockProvider([
			{
				events: [
					{ type: "reasoning_delta", itemId: "r1", delta: "summary" },
					{
						type: "reasoning_delta",
						itemId: "r1",
						delta: "",
						encryptedContent: "opaque1",
					},
					{
						type: "reasoning_delta",
						itemId: "r2",
						delta: "",
						encryptedContent: "opaque2",
					},
				],
				toolCalls: [
					call("pic", "read_image", { path: "i.gif" }),
					call("q", "ui_text", question),
				],
			},
		]),
		persistence: {
			async commit(batch) {
				commits.push(batch);
			},
		},
	});
	const pause = await paused(first.run({ prompt: [another, another] }));
	expect(
		pause.events.filter((e) => e.type === "model.reasoning_delta"),
	).toMatchObject([{ delta: "summary" }]);
	expect(commits[0]?.checkpoint).toBe(pause.checkpoint);
	expect(exportBlobs).toHaveBeenCalledExactlyOnceWith(
		[another.mediaId, image.mediaId],
		undefined,
	);
	expect(pause.checkpoint.mediaBlobs?.map((b) => b.mediaId)).toEqual([
		another.mediaId,
		image.mediaId,
	]);
	await first.close();
	media.clear();
	const serialized = JSON.stringify(pause.checkpoint);
	const checkpoint: RunCheckpoint = JSON.parse(serialized);
	const resolutions = [answer(checkpoint, { kind: "text", value: "yes" })];
	const fresh = createMediaService();
	const env = createMemoryEnvironment();
	const read = vi.spyOn(env, "readFileBytes");
	const fetch = vi.fn<typeof globalThis.fetch>(
		async () =>
			new Response(
				'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed"}\n\n',
			),
	);
	const next = createRunner({
		tools,
		media: fresh,
		env,
		provider: new ResponsesProvider({
			baseUrl: "https://host/v1",
			model: "test",
			fetch,
			replayReasoning: true,
		}),
	});
	const result = await next.run({ checkpoint, resolutions }).result;
	expect(result).toMatchObject({ status: "completed", text: "ok" });
	expect(read).not.toHaveBeenCalled();
	const { input } = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
	expect(input).toMatchObject([
		{
			role: "user",
			content: [{ type: "input_image" }, { type: "input_image" }],
		},
		{
			type: "reasoning",
			id: "r1",
			summary: [{ type: "summary_text", text: "summary" }],
			encrypted_content: "opaque1",
		},
		{ type: "reasoning", id: "r2", summary: [], encrypted_content: "opaque2" },
		{ type: "function_call", call_id: "pic" },
		{ type: "function_call", call_id: "q" },
		{
			type: "function_call_output",
			call_id: "pic",
			output: [{ type: "input_text" }, { type: "input_image", image_url: url }],
		},
		{ type: "function_call_output", call_id: "q" },
	]);
	await next.close();
	for (const media of [undefined, createMediaService({ maxEntries: 1 })]) {
		const runner = createRunner({
			media,
			tools,
			env: createMemoryEnvironment(),
			provider: createMockProvider([]),
		});
		const handle = runner.run({ checkpoint, resolutions });
		await expect(handle.result).rejects.toMatchObject({ code: "MEDIA_ERROR" });
		expect(await drain(handle)).toEqual([]);
		await runner.close();
	}
});
