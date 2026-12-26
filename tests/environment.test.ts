import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { LocalEnvironment } from "../src/index.js";
import { createMemoryEnvironment } from "../src/testing/index.js";

let base: string, root: string, env: LocalEnvironment;
beforeEach(async () => {
	base = await mkdtemp(path.join(tmpdir(), "dagent-"));
	root = path.join(base, "ws");
	await mkdir(root);
	env = new LocalEnvironment({
		workspaceRoot: root,
		blockedCommandPatterns: [/forbidden/g],
	});
});
afterEach(async () => {
	await rm(base, { recursive: true, force: true });
});
const boundary = { code: "BOUNDARY_VIOLATION" };
const invalid = { code: "INVALID_ARGUMENT" };
it("rejects siblings, broken links, ancestor escapes and symlink loops", async () => {
	const outside = `${root}-other`;
	await mkdir(outside);
	await writeFile(path.join(outside, "x"), "outside");
	await symlink(outside, path.join(root, "link"));
	await symlink(path.join(outside, "missing"), path.join(root, "broken"));
	await symlink("loop", path.join(root, "loop"));
	await symlink("broken", path.join(root, ".dagent-artifacts"));
	for (const name of [
		"../ws-other/x",
		"link/x",
		"link/new/file",
		"broken",
		"broken/nested/x",
		"loop/test",
		"bad\0name",
	]) {
		await expect(env.writeFile(name, "bad")).rejects.toMatchObject(boundary);
	}
	await expect(env.readFile("link/x")).rejects.toMatchObject(boundary);
	await expect(env.storeArtifact("out", "x")).rejects.toMatchObject(boundary);
	expect(await readFile(path.join(outside, "x"), "utf8")).toBe("outside");
	await expect(access(path.join(outside, "missing"))).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(await env.writeFile("..foo", "中")).toEqual({
		path: "..foo",
		bytesWritten: 3,
	});
	await expect(env.writeFile("..foo/x", "")).rejects.toMatchObject(invalid);
	expect(() => new LocalEnvironment(path.join(root, "..foo"))).toThrow();
	expect(() => new LocalEnvironment(path.join(root, "absent"))).toThrow();
});
it("validates regular files, byte limits and cancellation", async () => {
	await expect(env.readFile(".")).rejects.toMatchObject(invalid);
	await expect(env.readFileBytes(".")).rejects.toMatchObject(invalid);
	await env.writeFile("x", "中文");
	const small = new LocalEnvironment({ workspaceRoot: root, maxReadBytes: 5 });
	await expect(small.readFile("x")).rejects.toMatchObject(boundary);
	await expect(env.readFileBytes("x", { maxBytes: 5 })).rejects.toMatchObject(
		boundary,
	);
	await expect(env.exec("echo ok", { cwd: "x" })).rejects.toMatchObject(
		invalid,
	);
	await expect(env.glob("*", { cwd: "x" })).rejects.toMatchObject(invalid);
	const signal = AbortSignal.abort();
	for (const op of [
		() => env.grep("abc", { signal }),
		() => env.glob("*", { signal }),
		() => env.exec("echo ok", { signal }),
		() => env.readFile("x", { signal }),
	])
		await expect(op()).rejects.toMatchObject({ code: "ABORTED" });
});
it.each(["local", "memory"])(
	"handles line boundaries and artifact names in %s",
	async (kind) => {
		const fs = kind === "local" ? env : createMemoryEnvironment();
		for (const [content, totalLines] of [
			["", 0],
			["\n", 1],
			["a\nb\n", 2],
			["a\r\nb\r\n", 2],
		] as const) {
			await fs.writeFile("lines", content);
			expect(await fs.readFile("lines")).toEqual({
				content: totalLines === 2 ? "a\nb" : "",
				totalLines,
				truncated: false,
			});
		}
		expect(await fs.readFile("lines", { limit: 1 })).toEqual({
			content: "a",
			totalLines: 2,
			truncated: true,
			nextOffset: 2,
		});
		expect(await fs.readFile("lines", { offset: 3 })).toEqual({
			content: "",
			totalLines: 2,
			truncated: false,
		});
		await expect(fs.readFile("lines", { offset: 0 })).rejects.toMatchObject(
			invalid,
		);
		await expect(fs.readFile("lines", { limit: 1.2 })).rejects.toMatchObject(
			invalid,
		);
		for (const name of [".", "..", "../x", "a/b", "a\\b", "a\0"])
			await expect(fs.storeArtifact(name, "")).rejects.toMatchObject(boundary);
		expect(await fs.storeArtifact("ok", "content")).toBe(
			".dagent-artifacts/ok",
		);
		await expect(fs.writeFile("../x", "")).rejects.toMatchObject(boundary);
	},
);
it.each(["local", "memory"])(
	"probes one more result and uses root-relative paths in %s",
	async (kind) => {
		const fs = kind === "local" ? env : createMemoryEnvironment();
		for (const file of [
			"dir/a.ts",
			"dir/nested/b.ts",
			"dir/.git/c.ts",
			"dir/node_modules/d.ts",
			"dir/ignore.log",
		])
			await fs.writeFile(file, "Foo\nfoo\n");
		await fs.writeFile("dir/binary.ts", "foo\0");
		if (kind === "local") {
			await symlink(root, path.join(root, "dir", "cycle"));
			await symlink(base, path.join(root, "dir", "outside.ts"));
		}
		expect(await fs.glob("**/*.ts", { cwd: "dir", maxResults: 3 })).toEqual({
			paths: ["dir/a.ts", "dir/binary.ts", "dir/nested/b.ts"],
			truncated: false,
		});
		expect(
			await fs.glob("**/*.ts", { cwd: "dir", maxResults: 2 }),
		).toMatchObject({ truncated: true });
		await expect(fs.glob("/outside")).rejects.toMatchObject(boundary);
		const options = {
			path: "dir",
			glob: "**/*.ts",
			isRegex: true,
			caseSensitive: false,
		};
		const result = await fs.grep("^foo$", { ...options, maxResults: 4 });
		expect(result.truncated).toBe(false);
		expect(result.matches).toHaveLength(4);
		expect(result.matches[1]).toEqual({
			path: "dir/a.ts",
			line: 2,
			text: "foo",
		});
		expect(await fs.grep("foo", { ...options, maxResults: 3 })).toMatchObject({
			truncated: true,
		});
		expect((await fs.grep("Foo", { path: "dir/a.ts" })).matches).toHaveLength(
			1,
		);
		await expect(fs.grep("")).rejects.toMatchObject(invalid);
		await expect(fs.grep("[", { isRegex: true })).rejects.toMatchObject(
			invalid,
		);
	},
);
it("blocks dangerous commands, strips secrets and allows explicit overrides", async () => {
	for (const command of [
		"rm -rf /",
		"mkfs.ext4 /dev/example",
		"dd if=file of=/dev/example",
		":(){ :|:& };:",
		"shutdown -h now",
		"reboot",
		"forbidden",
		"forbidden",
	])
		await expect(env.exec(command)).rejects.toMatchObject({
			code: "PERMISSION_DENIED",
		});
	await expect(env.exec(" ")).rejects.toMatchObject(invalid);
	await expect(env.exec("true", { timeoutMs: NaN })).rejects.toMatchObject(
		invalid,
	);
	process.env.DAGENT_TEST_TOKEN = "sensitive";
	try {
		expect((await env.exec('printf "%s" "$DAGENT_TEST_TOKEN"')).stdout).toBe(
			"",
		);
		expect(
			(
				await env.exec('printf "%s" "$DAGENT_TEST_TOKEN"', {
					env: { DAGENT_TEST_TOKEN: "explicit" },
				})
			).stdout,
		).toBe("explicit");
	} finally {
		delete process.env.DAGENT_TEST_TOKEN;
	}
	await expect(
		new LocalEnvironment({
			workspaceRoot: root,
			shell: "/nonexistent-shell",
		}).exec("true"),
	).rejects.toMatchObject({ code: "TOOL_EXECUTION" });
});
it("decodes split characters and truncates at code point boundaries", async () => {
	for (const maxOutputBytes of [2, 3, 6, 7, 8]) {
		const result = await env.exec("printf '中😀文'", { maxOutputBytes });
		expect(result.truncated).toBe(true);
		expect(result.stdout).toBe(
			`${maxOutputBytes < 3 ? "" : maxOutputBytes < 7 ? "中" : "中😀"}\n[truncated]`,
		);
		expect(result.stdout).not.toContain("�");
	}
	const split = await env.exec(
		"printf '\\344'; sleep 0.02; printf '\\270\\255'",
	);
	expect(split.stdout).toBe("中");
	expect((await env.exec("printf abc >&2", { maxOutputBytes: 2 })).stderr).toBe(
		"ab\n[truncated]",
	);
});
it("terminates child groups on timeout or cancellation, escalating past ignored TERM", async () => {
	const command = "(trap '' TERM; sleep 1; touch leaked) & wait";
	const controller = new AbortController();
	const aborted = env.exec(command, { signal: controller.signal });
	setTimeout(() => controller.abort(), 70);
	await Promise.all([
		expect(aborted).rejects.toMatchObject({ code: "ABORTED" }),
		expect(env.exec(command, { timeoutMs: 70 })).resolves.toMatchObject({
			timedOut: true,
		}),
	]);
	await wait(550);
	await expect(access(path.join(root, "leaked"))).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("counts each canonical glob target once before applying the result limit", async () => {
	await env.writeFile("file.txt", "one");
	for (const alias of ["a.txt", "b.txt"])
		await symlink("file.txt", path.join(root, alias));
	expect(await env.glob("*.txt", { maxResults: 1 })).toEqual({
		paths: ["file.txt"],
		truncated: false,
	});
	await env.writeFile("second.txt", "two");
	expect((await env.glob("*.txt", { maxResults: 1 })).truncated).toBe(true);
});

it.each(["local", "memory"])(
	"applies the same grep glob syntax to paths and basenames in %s",
	async (kind) => {
		const fs = kind === "local" ? env : createMemoryEnvironment();
		const files = [
			"src/a.ts",
			"src/lib/b.ts",
			"src/lib/bb.ts",
			"src/lib/bXts",
			"src/lib/[b].txt",
		];
		for (const file of files) await fs.writeFile(file, "target");
		for (const [glob, expected] of [
			["src/*.ts", ["src/a.ts"]],
			["src/**/?.ts", ["src/a.ts", "src/lib/b.ts"]],
			["b*.ts", ["src/lib/b.ts", "src/lib/bb.ts"]],
			["**/[b].txt", ["src/lib/[b].txt"]],
			["src/**/b.ts", ["src/lib/b.ts"]],
		] as const) {
			const { matches } = await fs.grep("target", { glob });
			expect(matches.map((m) => m.path).sort()).toEqual(expected);
		}
	},
);

it("preserves sticky command matching without changing caller regex state", async () => {
	const sticky = /echo/y;
	const global = /blocked/g;
	sticky.lastIndex = 5;
	global.lastIndex = 2;
	const local = new LocalEnvironment({
		workspaceRoot: root,
		blockedCommandPatterns: [sticky, global],
	});
	for (let n = 0; n < 2; n++) {
		await expect(local.exec("echo hello")).rejects.toMatchObject({
			code: "PERMISSION_DENIED",
		});
		await expect(local.exec("printf blocked")).rejects.toMatchObject({
			code: "PERMISSION_DENIED",
		});
		expect((await local.exec("printf echo")).stdout).toBe("echo");
	}
	expect(sticky.lastIndex).toBe(5);
	expect(global.lastIndex).toBe(2);
});
