import assert from "node:assert/strict";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRunner } from "../src/index.js";
import {
	createFsSkillStore,
	createSkillToolProvider,
	FsSkillStore,
} from "../src/skills/index.js";
import {
	createMemoryEnvironment,
	createMockProvider,
} from "../src/testing/index.js";
import { call, drain } from "./runtime-helpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, open: vi.fn(actual.open) };
});

const boundary = { code: "BOUNDARY_VIOLATION" };
const invalid = { code: "INVALID_ARGUMENT" };
const skillError = { code: "SKILL_ERROR" };
let base: string, root: string, store: FsSkillStore;
beforeEach(async () => {
	base = await fs.mkdtemp(path.join(tmpdir(), "dagent-skills-"));
	root = path.join(base, "skills");
	await fs.mkdir(root);
	store = new FsSkillStore({ roots: [root] });
});
afterEach(async () => {
	vi.mocked(fs.open).mockClear();
	await fs.rm(base, { recursive: true, force: true });
});

async function skill(
	directory: string,
	fields = "description: example",
	body = "Instructions",
	parent = root,
) {
	const dir = path.join(parent, directory);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(
		path.join(dir, "SKILL.md"),
		`---\n${fields}\n---\n${body}\n`,
	);
	return dir;
}

it("validates configuration, missing roots and non-directory roots", async () => {
	for (const options of [
		{ roots: [] },
		{ roots: [" "] },
		{ roots: [root], maxFileBytes: 0 },
		{ roots: [root], maxFileBytes: Infinity },
		{ roots: [root], maxResourcesPerSkill: 1.2 },
	])
		expect(() => new FsSkillStore(options)).toThrow(
			expect.objectContaining(invalid),
		);
	const file = path.join(root, "file");
	const bad = new FsSkillStore({ roots: [file] });
	await expect(bad.list()).rejects.toMatchObject(skillError);
	await fs.writeFile(file, "x");
	await expect(bad.list()).rejects.toMatchObject(skillError);
	await expect(store.get("../unknown")).rejects.toMatchObject(invalid);
});

it("reads flat metadata and preserves text, with earlier roots taking precedence", async () => {
	const other = path.join(base, "other");
	const first = await skill(
		"folder",
		`# comment

name: 'alpha' # prefer this skill
description: "First: \\"line\\""
author: 'O''Brien'
topic: tools # category`,
		"  read this  ",
	);
	await fs.writeFile(path.join(first, "notes.txt"), "hello\n");
	await skill(
		"alternative",
		"name: alpha\ndescription: second",
		"ignored",
		other,
	);
	await skill("Beta", "description: another", "body", other);
	await fs.mkdir(path.join(root, "empty"));
	await fs.writeFile(path.join(root, "file"), "ordinary file");
	await skill(".hidden", "broken");
	await skill("node_modules", "broken");
	const multiple = new FsSkillStore({ roots: [root, other] });
	const alpha = {
		name: "alpha",
		description: 'First: "line"',
		metadata: { author: "O'Brien", topic: "tools" },
	};
	expect(await multiple.list()).toEqual([
		{ name: "Beta", description: "another" },
		alpha,
	]);
	expect(await multiple.get("alpha")).toEqual({
		...alpha,
		content: "read this",
		resources: ["notes.txt"],
	});
	expect(await multiple.readResource("alpha", "notes.txt")).toBe("hello\n");
	expect(await multiple.get("folder")).toBeUndefined();
	expect(await multiple.get("missing")).toBeUndefined();
	await skill("also", "name: alpha\ndescription: duplicate");
	await expect(multiple.list()).rejects.toMatchObject(skillError);
	await expect(multiple.get("alpha")).rejects.toMatchObject(skillError);
});

it.each([
	"",
	"name: abc",
	"description: ' '",
	"description: # comment only",
	"description: x\nname: ../test",
	'description: "bad',
	"description: |\n  multiline",
	"description: test\nfield:\n  nested: value",
])("rejects invalid frontmatter %j", async (fields) => {
	await skill("example", fields);
	await expect(store.list()).rejects.toMatchObject(skillError);
});

it("requires a closed opening block and accepts a UTF-8 BOM and CRLF", async () => {
	const dir = await skill("demo");
	const file = path.join(dir, "SKILL.md");
	for (const malformed of [
		"no frontmatter",
		"---\ndescription: test",
		"preamble\n---\ndescription: test\n---",
	]) {
		await fs.writeFile(file, malformed);
		await expect(store.list()).rejects.toMatchObject(skillError);
	}
	await fs.writeFile(file, "\uFEFF---\r\ndescription: test\r\n---\r\n正文\r\n");
	expect(await store.get("demo")).toMatchObject({
		name: "demo",
		content: "正文",
	});
});

it("enforces the skill directory boundary for SKILL.md during discovery itself", async () => {
	const b = await skill("B");
	const a = path.join(root, "A");
	await fs.mkdir(a);
	const manifest = path.join(a, "SKILL.md");
	for (const target of [path.join(b, "SKILL.md"), path.join(base, "missing")]) {
		await fs.symlink(target, manifest);
		await expect(store.list()).rejects.toMatchObject(boundary);
		await expect(store.get("A")).rejects.toMatchObject(boundary);
		await fs.unlink(manifest);
	}
});

it("rejects root aliases, escaping directories and dangling directory links", async () => {
	const link = path.join(root, "link");
	await fs.mkdir(`${root}-other`);
	for (const target of [root, `${root}-other`, path.join(base, "missing")]) {
		await fs.symlink(target, link);
		await expect(store.list()).rejects.toMatchObject(boundary);
		await fs.unlink(link);
	}
});

it("limits sorted resource paths and skips directory links without restricting direct reads to the listing", async () => {
	const dir = await skill("read");
	await fs.mkdir(path.join(dir, "a"));
	await fs.mkdir(path.join(dir, ".git"));
	await fs.mkdir(path.join(dir, "node_modules"));
	for (const file of [
		"z",
		"a/x",
		"a/T",
		"a.txt",
		"a/.env",
		".git/config",
		"node_modules/secret",
	])
		await fs.writeFile(path.join(dir, file), file);
	await fs.symlink(dir, path.join(dir, "a", "loop"));
	await fs.symlink("z", path.join(dir, "ref"));
	const capped = new FsSkillStore({ roots: [root], maxResourcesPerSkill: 2 });
	expect((await capped.get("read"))?.resources).toEqual(["a.txt", "a/T"]);
	expect((await store.get("read"))?.resources).toEqual([
		"a.txt",
		"a/T",
		"a/x",
		"ref",
		"z",
	]);
	expect(await capped.readResource("read", "a/x")).toBe("a/x");
	expect(await store.readResource("read", "ref")).toBe("z");
	expect(await store.readResource("read", "absent")).toBeUndefined();
	await expect(store.readResource("read", "a")).rejects.toMatchObject(
		skillError,
	);
});

it("checks requested and resolved resource paths, including sibling and hidden targets", async () => {
	const dir = await skill("s");
	const sibling = await skill("s-other");
	await fs.writeFile(path.join(base, "outside"), "outside");
	await fs.mkdir(path.join(dir, "node_modules"));
	await fs.writeFile(path.join(dir, "node_modules", "dep"), "hidden");
	await fs.writeFile(path.join(dir, ".secret"), "hidden");
	await fs.symlink(path.join(dir, ".secret"), path.join(dir, "hidden"));
	await fs.symlink(path.join(dir, "node_modules"), path.join(dir, "deps"));
	await fs.symlink(path.join(base, "outside"), path.join(dir, "outside"));
	await fs.symlink(sibling, path.join(dir, "other"));
	await fs.symlink("missing", path.join(dir, "broken"));
	expect((await store.get("s"))?.resources).toEqual([]);
	for (const resource of [
		"a//b",
		"a/",
		"../s-other/SKILL.md",
		"x/../SKILL.md",
		"bad\0name",
		path.join(dir, "SKILL.md"),
		"C:\\absolute",
		"node_modules/dep",
		".secret",
		".git/config",
		"hidden",
		"deps/dep",
		"outside",
		"other/SKILL.md",
		"broken",
	])
		await expect(
			store.readResource("s", resource),
			resource,
		).rejects.toMatchObject(boundary);
});

it("rejects malformed UTF-8 in resources and skill documents without replacement characters", async () => {
	const dir = await skill("test");
	const malformed = Buffer.from([0xc3, 0x28]);
	const expected = { code: "SKILL_ERROR", cause: expect.any(TypeError) };
	await fs.writeFile(path.join(dir, "notes"), malformed);
	await expect(store.readResource("test", "notes")).rejects.toMatchObject(
		expected,
	);
	await fs.appendFile(path.join(dir, "SKILL.md"), malformed);
	await expect(store.list()).rejects.toMatchObject(expected);
});

it("enforces byte limits on documents and resources and rejects NUL data", async () => {
	const dir = await skill("test");
	const small = createFsSkillStore({ roots: [root], maxFileBytes: 60 });
	expect(small).toBeInstanceOf(FsSkillStore);
	const file = path.join(dir, "resource");
	await fs.writeFile(file, "中".repeat(20));
	expect(await small.readResource("test", "resource")).toBe("中".repeat(20));
	await fs.appendFile(file, "!");
	await expect(small.readResource("test", "resource")).rejects.toMatchObject(
		skillError,
	);
	await fs.writeFile(file, "hello\0world");
	await expect(small.readResource("test", "resource")).rejects.toMatchObject(
		skillError,
	);
	const manifest = path.join(dir, "SKILL.md");
	await fs.appendFile(manifest, "\0");
	await expect(small.list()).rejects.toMatchObject(skillError);
	await fs.writeFile(manifest, "X".repeat(61));
	await expect(small.list()).rejects.toMatchObject(skillError);
});

it("opens once with read-only flags and caps reads even if a file grows after stat", async () => {
	const dir = await skill("test");
	const manifest = path.join(dir, "SKILL.md");
	const small = new FsSkillStore({ roots: [root], maxFileBytes: 64 });
	const original = await vi.importActual<typeof fs>("node:fs/promises");
	const opened = vi
		.mocked(fs.open)
		.mockImplementationOnce(async (target, flags) => {
			await fs.appendFile(manifest, "x".repeat(128));
			const handle = await original.open(target, flags);
			vi.spyOn(handle, "read");
			return handle;
		});
	await expect(small.list()).rejects.toMatchObject(skillError);
	expect(opened).toHaveBeenCalledExactlyOnceWith(
		manifest,
		constants.O_RDONLY | constants.O_NOFOLLOW,
	);
	const handle = await opened.mock.results[0]?.value;
	expect(handle.read).toHaveBeenCalledExactlyOnceWith(
		expect.any(Buffer),
		0,
		65,
	);
	expect(handle.fd).toBe(-1);
});

it("honors cancellation in all store operations", async () => {
	const signal = AbortSignal.abort();
	for (const op of [
		() => store.list(signal),
		() => store.get("test", signal),
		() => store.readResource("test", "file", signal),
	])
		await expect(op()).rejects.toMatchObject({ code: "ABORTED" });
});

it("reports unavailable skills and resources, and propagates boundary errors", async () => {
	await skill("test");
	const provider = createSkillToolProvider(store);
	expect(provider.id).toBe("skills");
	const [list, view] = await provider.loadTools();
	assert(view && list);
	expect(view.parallelSafe && list.parallelSafe).toBe(true);
	const ctx = {
		env: createMemoryEnvironment(),
		toolCallId: "id",
		signal: new AbortController().signal,
	};
	for (const args of [
		{ name: "missing" },
		{ name: "test", resourcePath: "missing" },
		{ name: "missing", resourcePath: "missing" },
	])
		await expect(view.execute(args, ctx)).resolves.toMatchObject({
			isError: true,
		});
	await expect(
		view.execute({ name: "test", resourcePath: "../another" }, ctx),
	).rejects.toMatchObject(boundary);
	const custom = createSkillToolProvider(
		{
			list: async () => [
				{ name: "z", description: "last" },
				{ name: "A", description: "first" },
			],
			get: async () => undefined,
		},
		{ id: "special" },
	);
	expect(custom.id).toBe("special");
	const [sorted, unavailable] = await custom.loadTools();
	assert(sorted && unavailable);
	expect((await sorted.execute({}, ctx)).content).toEqual([
		{
			type: "text",
			text: '[{"name":"A","description":"first"},{"name":"z","description":"last"}]',
		},
	]);
	await expect(
		unavailable.execute({ name: "z", resourcePath: "file" }, ctx),
	).resolves.toMatchObject({ isError: true });
});

it("passes summaries, skill text and resources through Runner in tool call order", async () => {
	const dir = await skill("learn");
	await fs.writeFile(path.join(dir, "extra.md"), "More content");
	const provider = createMockProvider([
		{
			toolCalls: [
				call("list", "skill_list"),
				call("view", "skill_view", { name: "learn" }),
				call("read", "skill_view", { name: "learn", resourcePath: "extra.md" }),
			],
		},
		{ text: "done" },
	]);
	const runner = createRunner({
		provider,
		env: createMemoryEnvironment(),
		toolProviders: [createSkillToolProvider(store)],
	});
	const run = runner.run({ prompt: "go" });
	await drain(run);
	expect(await run.result).toMatchObject({ status: "completed", text: "done" });
	expect(provider.requests[1]?.messages.slice(-3)).toMatchObject([
		{
			role: "tool",
			toolCallId: "list",
			content: [{ text: '[{"name":"learn","description":"example"}]' }],
		},
		{
			role: "tool",
			toolCallId: "view",
			content: [
				{ text: expect.stringMatching(/Instructions[\s\S]*extra\.md/) },
			],
		},
		{ role: "tool", toolCallId: "read", content: [{ text: "More content" }] },
	]);
	await runner.close();
});
