import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
	createMediaService,
	createUiTools,
	createWorkspaceTools,
	DagentError,
	defineTool,
	MAX_SINGLE_MEDIA_BLOB_BYTES,
	type Tool,
	ToolRegistry,
} from "../src/index.js";
import { createMemoryEnvironment } from "../src/testing/index.js";

function named(name: string) {
	return defineTool({
		name,
		description: "example",
		schema: z.strictObject({ q: z.string(), limit: z.number().default(1) }),
		needsApproval: (input) => input.limit > 1,
		async execute(input) {
			return { content: [{ type: "text", text: input.q }] };
		},
	});
}
it("accepts strongly typed tools and produces Draft-07 object inputs", () => {
	const tool = named("ask");
	const tools: readonly Tool[] = [tool];
	expect(tools[0]?.inputSchema).toMatchObject({
		type: "object",
		required: ["q"],
		additionalProperties: false,
	});
	expect(tool.inputSchema).not.toHaveProperty("$schema");
	expect(tool.parseArgs('{"q":"a"}')).toEqual({ q: "a", limit: 1 });
	for (const raw of ["{", "{}", '{"q":"a","x":1}'])
		expect(() => tool.parseArgs(raw)).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	expect(() => named("bad.name")).toThrow(DagentError);
	expect(() =>
		defineTool({
			name: "bad",
			description: "bad",
			schema: z.string(),
			execute: async () => ({ content: [] }),
		}),
	).toThrow(DagentError);
});
it("registers atomically and sorts allowed snapshots by code point", () => {
	const registry = new ToolRegistry();
	registry.registerMany(["a", "_", "Z"].map(named));
	expect(() => registry.registerMany([named("b"), named("a")])).toThrow(
		DagentError,
	);
	expect(registry.has("b")).toBe(false);
	expect(registry.listDefinitions().map((t) => t.name)).toEqual([
		"Z",
		"_",
		"a",
	]);
	expect([...registry.snapshot(new Set(["a", "Z"])).keys()]).toEqual([
		"Z",
		"a",
	]);
	expect(() => registry.snapshot(new Set(["none"]))).toThrow(
		expect.objectContaining({ code: "TOOL_NOT_FOUND" }),
	);
});
it("shares loads, retries a failed batch and later loads only new providers", async () => {
	const registry = new ToolRegistry();
	const loadTools = vi.fn(async () => [named("a")]);
	registry.registerProvider({ id: "p", loadTools });
	expect(() => registry.registerProvider({ id: "p", loadTools })).toThrow();
	const second = vi
		.fn(async () => [named("b")])
		.mockResolvedValueOnce([named("a")]);
	registry.registerProvider({ id: "second", loadTools: second });
	const failed = registry.ensureProvidersLoaded();
	expect(registry.ensureProvidersLoaded()).toBe(failed);
	await expect(failed).rejects.toThrow();
	expect(registry.list()).toEqual([]);
	await Promise.all([
		registry.ensureProvidersLoaded(),
		registry.ensureProvidersLoaded(),
	]);
	registry.registerProvider({
		id: "third",
		loadTools: async () => [named("c")],
	});
	await registry.ensureProvidersLoaded();
	expect(loadTools).toHaveBeenCalledTimes(2);
	expect(second).toHaveBeenCalledTimes(2);
	expect(registry.list().map((t) => t.name)).toEqual(["a", "b", "c"]);
});
it("removes dynamic tools and aggregates serial cleanup errors", async () => {
	const registry = new ToolRegistry();
	registry.register(named("keep"));
	const order: string[] = [];
	for (const id of ["a", "b"])
		registry.registerProvider({
			id,
			loadTools: async () => [named(id)],
			async dispose() {
				await Promise.resolve();
				order.push(id);
				throw new Error(id);
			},
		});
	await registry.ensureProvidersLoaded();
	await expect(registry.dispose()).rejects.toBeInstanceOf(AggregateError);
	expect(order).toEqual(["a", "b"]);
	expect(registry.list().map((t) => t.name)).toEqual(["keep"]);
});
function workspace(files: Record<string, string | Uint8Array> = {}) {
	const env = createMemoryEnvironment(files, {
		exec: () => ({
			exitCode: 2,
			timedOut: false,
			stdout: "",
			stderr: "bad",
			truncated: false,
		}),
	});
	const registry = new ToolRegistry();
	registry.registerMany(createWorkspaceTools());
	return {
		env,
		call(name: string, args: unknown) {
			const tool = registry.get(name);
			if (!tool) throw new Error(name);
			return tool.execute(tool.parseArgs(JSON.stringify(args)), {
				env,
				signal: new AbortController().signal,
				toolCallId: "a",
			});
		},
	};
}
it("advertises only allowed builtins and attaches valid cursors", async () => {
	expect(createWorkspaceTools({ readOnly: true }).map((t) => t.name)).toEqual([
		"read_file",
		"glob",
		"grep",
		"read_image",
	]);
	expect(
		createWorkspaceTools({ allowExec: false }).map((t) => t.name),
	).not.toContain("exec");
	const { call } = workspace({ empty: "", test: "a\nb" });
	for (const args of [
		{ path: "empty" },
		{ path: "test" },
		{ path: "test", offset: 5 },
	])
		expect(await call("read_file", args)).not.toHaveProperty("cursor");
	expect((await call("read_file", { path: "test", limit: 1 })).cursor).toEqual({
		offset: 2,
		limit: 1,
	});
	expect((await call("exec", { command: "false" })).isError).toBe(true);
});
it("edits the whole file preserving UTF-8, CRLF, final newline and literal replacement characters", async () => {
	const prefix = `\uFEFF${"line\r\n".repeat(250)}`;
	const { env, call } = workspace({
		x: `${prefix}aaaa\r\n`,
		bad: new Uint8Array([255]),
		binary: "\0",
	});
	const args = { path: "x", oldText: "aa", newText: "$&$$$1" };
	expect((await call("edit_file", args)).isError).toBe(true);
	expect(
		(await call("edit_file", { ...args, expectedReplacements: 2 })).isError,
	).toBe(false);
	expect((await env.readFileBytes("x")).data).toEqual(
		new TextEncoder().encode(`${prefix}$&$$$1$&$$$1\r\n`),
	);
	for (const path of ["bad", "binary"])
		expect((await call("edit_file", { ...args, path })).isError).toBe(true);
});

it("declares exclusive UI tools, validates options and requires a channel outside the runner", async () => {
	const tools = createUiTools();
	expect(tools.map((t) => t.name)).toEqual([
		"ui_confirm",
		"ui_text",
		"ui_select",
	]);
	const question = { title: "Choose", message: "Pick one" };
	const option = { label: "A", value: "a" };
	for (const tool of tools) {
		expect(tool.parallelSafe).toBe(false);
		expect(tool.uiSpec).toBeDefined();
		const args = tool.parseArgs(
			JSON.stringify({ ...question, options: [option] }),
		);
		await expect(
			tool.execute(args, {
				env: createMemoryEnvironment(),
				signal: new AbortController().signal,
				toolCallId: "id",
			}),
		).rejects.toMatchObject({
			code: "INVALID_STATE",
			message: "UI channel required",
		});
		if (tool.name === "ui_select") {
			for (const options of [
				[],
				[option, option],
				[{ ...option, label: "" }],
				[{ ...option, value: "" }],
			])
				expect(() =>
					tool.parseArgs(JSON.stringify({ ...question, options })),
				).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
		}
	}
});

it("loads an image through the read-only tool set and requires a media service", async () => {
	const tool = createWorkspaceTools({ readOnly: true }).find(
		(t) => t.name === "read_image",
	);
	if (!tool) throw new Error("Missing read_image");
	expect(tool.parallelSafe).toBe(true);
	expect(() => tool.parseArgs('{"path":""}')).toThrow(
		expect.objectContaining({ code: "INVALID_ARGUMENT" }),
	);
	const path = "view.gif";
	const env = createMemoryEnvironment({
		[path]: Buffer.from("4749463839610a000500000000", "hex"),
	});
	const read = vi.spyOn(env, "readFileBytes");
	const ctx = { env, signal: new AbortController().signal, toolCallId: "r" };
	await expect(tool.execute({ path }, ctx)).rejects.toMatchObject({
		code: "MEDIA_ERROR",
	});
	expect(read).not.toHaveBeenCalled();
	const media = createMediaService();
	const result = await tool.execute({ path }, { ...ctx, media });
	expect(read).toHaveBeenCalledWith(path, {
		maxBytes: MAX_SINGLE_MEDIA_BLOB_BYTES,
		signal: ctx.signal,
	});
	expect(result.content).toMatchObject([
		{ type: "text", text: "Image loaded from view.gif (image/gif, 10x5)" },
		{ type: "image", width: 10, height: 5 },
	]);
});
