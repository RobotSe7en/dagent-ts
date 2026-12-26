import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const core = [
	"protocol",
	"environment",
	"provider",
	"media",
	"tools",
	"context",
	"runtime",
];
const allowed: Record<string, string[]> = {
	protocol: [],
	environment: ["protocol"],
	provider: ["protocol"],
	media: ["protocol"],
	tools: ["protocol", "environment"],
	context: ["protocol", "provider"],
	runtime: core.filter((m) => m !== "runtime"),
	mcp: ["protocol", "tools"],
	skills: ["protocol", "tools"],
	root: core,
	testing: core,
};
const forbidden = [
	"resolveWorkspacePath",
	"canonicalizeSafePath",
	"isPathInside",
	"toPosixRelative",
	"assertCommandAllowed",
	"sanitizeEnv",
	"assertValidToolName",
];
const sources = ["src", "tests"].flatMap((root) =>
	readdirSync(root, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".ts"))
		.map((name) => {
			const file = path.posix.join(root, name.replaceAll("\\", "/"));
			return ts.createSourceFile(
				file,
				readFileSync(file, "utf8"),
				ts.ScriptTarget.Latest,
				true,
			);
		}),
);
const prod = sources.filter((s) => s.fileName.startsWith("src/"));
function moduleOf(file: string) {
	return file === "src/index.ts" ? "root" : (file.split("/")[1] ?? "");
}
function walk(node: ts.Node, visit: (node: ts.Node) => void) {
	visit(node);
	node.forEachChild((n) => walk(n, visit));
}
function checkSkillFs(source: ts.SourceFile, imports: ts.StringLiteralLike[]) {
	const opens = new Set<string>();
	const constants = new Set<string>();
	const failures: string[] = [];
	for (const spec of imports) {
		const clause = ts.isImportDeclaration(spec.parent)
			? spec.parent.importClause
			: undefined;
		const bindings = clause?.namedBindings;
		if (clause?.name || !bindings || !ts.isNamedImports(bindings)) {
			failures.push("only named fs imports allowed");
			continue;
		}
		const allowedNames = spec.text.endsWith("/promises")
			? ["lstat", "open", "readdir", "realpath", "stat"]
			: ["constants"];
		for (const item of bindings.elements) {
			const original = (item.propertyName ?? item.name).text;
			if (!allowedNames.includes(original)) failures.push(original);
			if (original === "open") opens.add(item.name.text);
			if (original === "constants") constants.add(item.name.text);
		}
	}
	function flag(node: ts.Node | undefined, name: string) {
		return (
			node &&
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			constants.has(node.expression.text) &&
			node.name.text === name
		);
	}
	walk(source, (n) => {
		if (
			!ts.isIdentifier(n) ||
			!opens.has(n.text) ||
			ts.isImportSpecifier(n.parent)
		)
			return;
		const call = n.parent;
		const flags =
			ts.isCallExpression(call) && call.expression === n
				? call.arguments[1]
				: undefined;
		if (flag(flags, "O_RDONLY")) return;
		if (
			flags &&
			ts.isBinaryExpression(flags) &&
			flags.operatorToken.kind === ts.SyntaxKind.BarToken &&
			flag(flags.left, "O_RDONLY") &&
			flag(flags.right, "O_NOFOLLOW")
		)
			return;
		failures.push("expected direct read-only open");
	});
	return failures.map((reason) => `${source.fileName} ${reason}`);
}
interface Edge {
	file: string;
	from: string;
	spec: string;
	typeOnly: boolean;
	dynamic: boolean;
	target?: string;
	to?: string;
}
const edges: Edge[] = [];
const violations: string[] = [];
for (const source of prod) {
	const file = source.fileName;
	const from = moduleOf(file);
	const skillFsImports: ts.StringLiteralLike[] = [];
	function record(
		expr: ts.Node | undefined,
		typeOnly = false,
		dynamic = false,
	) {
		if (!expr || !ts.isStringLiteralLike(expr)) {
			violations.push(`${file} nonliteral import`);
			return;
		}
		const spec = expr.text;
		if (from === "skills" && /^(?:node:)?fs(?:\/promises)?$/.test(spec))
			skillFsImports.push(expr);
		const target = spec.startsWith(".")
			? path.posix.join(path.posix.dirname(file), spec).replace(/\.js$/, ".ts")
			: undefined;
		edges.push({
			file,
			from,
			spec,
			target,
			to: target && moduleOf(target),
			typeOnly,
			dynamic,
		});
	}
	walk(source, (n) => {
		if (ts.isImportDeclaration(n)) {
			const clause = n.importClause,
				bindings = clause?.namedBindings;
			record(
				n.moduleSpecifier,
				!!(
					clause?.isTypeOnly ||
					(!clause?.name &&
						bindings &&
						ts.isNamedImports(bindings) &&
						bindings.elements.length &&
						bindings.elements.every((e) => e.isTypeOnly))
				),
			);
		} else if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
			const bindings = n.exportClause;
			record(
				n.moduleSpecifier,
				!!(
					n.isTypeOnly ||
					(bindings &&
						ts.isNamedExports(bindings) &&
						bindings.elements.length &&
						bindings.elements.every((e) => e.isTypeOnly))
				),
			);
		} else if (ts.isCallExpression(n)) {
			if (n.expression.kind === ts.SyntaxKind.ImportKeyword)
				record(n.arguments[0], false, true);
			if (ts.isIdentifier(n.expression) && n.expression.text === "require")
				record(n.arguments[0]);
		} else if (ts.isImportTypeNode(n)) {
			record(
				ts.isLiteralTypeNode(n.argument) ? n.argument.literal : undefined,
				true,
			);
		} else if (ts.isExternalModuleReference(n)) record(n.expression);
		if (
			ts.isIdentifier(n) &&
			((from === "protocol" && n.text === "Buffer") ||
				["getBuiltinModule", "createRequire"].includes(n.text))
		)
			violations.push(`${file} ${n.text}`);
		if (
			ts.isStringLiteralLike(n) &&
			["getBuiltinModule", "createRequire"].includes(n.text)
		)
			violations.push(file);
	});
	if (skillFsImports.length)
		violations.push(...checkSkillFs(source, skillFsImports));
}
it("1. requires sibling entry points and resolvable local imports", () => {
	for (const e of edges) {
		if (!e.target) {
			expect(path.isAbsolute(e.spec)).toBe(false);
			continue;
		}
		expect(
			prod.some((s) => s.fileName === e.target),
			e.file,
		).toBe(true);
		if (e.to !== e.from)
			expect(e.spec).toBe(`${e.from === "root" ? "." : ".."}/${e.to}/index.js`);
	}
});
it("2. enforces the module matrix", () => {
	for (const s of prod)
		expect(Object.hasOwn(allowed, moduleOf(s.fileName))).toBe(true);
	for (const e of edges)
		if (e.to && e.to !== e.from)
			expect(allowed[e.from], e.file).toContain(e.to);
});
it("3. permits only provider types in context", () => {
	for (const e of edges)
		if (e.from === "context" && e.to === "provider")
			expect(e.typeOnly, e.file).toBe(true);
});
it("4. isolates builtins and bans self imports and indirect loaders", () => {
	expect(violations).toEqual([]);
	for (const { file, from, spec } of edges) {
		expect(spec).not.toMatch(/^dagent-ts(?:\/|$)/);
		if (!isBuiltin(spec) && !spec.startsWith("node:")) continue;
		expect(from, file).not.toBe("protocol");
		const name = spec.replace(/^node:/, "");
		expect(name).not.toBe("async_hooks");
		if (name === "child_process") expect(from).toBe("environment");
		if (/^fs(?:\/|$)/.test(name))
			expect(["environment", "skills"]).toContain(from);
	}
});
it("5. isolates optional dependencies", () => {
	for (const e of edges) {
		if (/^sharp(?:\/|$)/.test(e.spec)) {
			expect(e.from).toBe("media");
			expect(e.dynamic || e.typeOnly).toBe(true);
		}
		if (e.spec.startsWith("@modelcontextprotocol/")) expect(e.from).toBe("mcp");
	}
});
it("rejects write flags, aliases of write APIs and indirect fs imports in skills", () => {
	function audit(code: string) {
		const source = ts.createSourceFile(
			"skill.ts",
			code,
			ts.ScriptTarget.Latest,
			true,
		);
		const imports: ts.StringLiteralLike[] = [];
		walk(source, (n) => {
			if (
				ts.isStringLiteralLike(n) &&
				/^(?:node:)?fs(?:\/promises)?$/.test(n.text)
			)
				imports.push(n);
		});
		return checkSkillFs(source, imports);
	}
	const prefix =
		'import {constants as c} from "fs"; import {open as read} from "node:fs/promises";';
	expect(audit(`${prefix}read(path, c.O_RDONLY | c.O_NOFOLLOW)`)).toEqual([]);
	for (const code of [
		'import {writeFile as stat} from "fs/promises"',
		'import fs from "node:fs"',
		'import * as fs from "fs"',
		'import("node:fs/promises")',
		'export {stat} from "node:fs/promises"',
		`${prefix}read(path, "w")`,
		`${prefix}read(path, c.O_RDONLY | c.O_CREAT)`,
		`${prefix}const write = read`,
	])
		expect(audit(code), code).not.toEqual([]);
});
it("6. protects every barrel and the loaded root API", async () => {
	for (const s of prod.filter((s) => s.fileName.endsWith("/index.ts"))) {
		for (const n of s.statements) {
			if (!ts.isExportDeclaration(n)) continue;
			if (n.moduleSpecifier)
				expect(n.moduleSpecifier.getText()).not.toContain("/boundary.js");
			walk(n, (child) => {
				if (ts.isIdentifier(child))
					expect(forbidden, s.fileName).not.toContain(child.text);
			});
		}
	}
	const api = await import("../src/index.js");
	for (const symbol of forbidden)
		expect(Object.keys(api)).not.toContain(symbol);
});
it("7. checks syntax in source and tests", () => {
	expect(existsSync("src/types")).toBe(false);
	const failures: string[] = [];
	for (const s of sources)
		walk(s, (n) => {
			if (
				ts.isEnumDeclaration(n) ||
				ts.isModuleDeclaration(n) ||
				n.kind === ts.SyntaxKind.AnyKeyword
			)
				failures.push(s.fileName);
		});
	expect(failures).toEqual([]);
});
it("8. detects file and module cycles including type imports", () => {
	for (const level of ["file", "module"]) {
		const graph = new Map<string, string[]>();
		for (const e of edges) {
			const [from, to] = level === "file" ? [e.file, e.target] : [e.from, e.to];
			if (!from || !to || (level === "module" && from === to)) continue;
			const list = graph.get(from) ?? [];
			list.push(to);
			graph.set(from, list);
		}
		const color = new Map<string, "gray" | "black">();
		function visit(name: string, stack: string[]) {
			if (color.get(name) === "black") return;
			if (color.get(name) === "gray")
				throw new Error([...stack, name].join(" -> "));
			color.set(name, "gray");
			for (const child of graph.get(name) ?? []) visit(child, [...stack, name]);
			color.set(name, "black");
		}
		for (const name of graph.keys()) visit(name, []);
	}
});
it("9. maps every published JS and declaration pair to its TS entry", () => {
	const manifest = JSON.parse(readFileSync("package.json", "utf8"));
	expect(Object.keys(manifest.exports).sort()).toEqual([
		".",
		"./mcp",
		"./skills",
		"./testing",
	]);
	for (const [key, entry] of Object.entries(manifest.exports)) {
		const stem = key === "." ? "index" : `${key.slice(2)}/index`;
		expect(entry).toEqual({
			types: `./dist/${stem}.d.ts`,
			import: `./dist/${stem}.js`,
		});
		expect(existsSync(`src/${stem}.ts`)).toBe(true);
	}
});
