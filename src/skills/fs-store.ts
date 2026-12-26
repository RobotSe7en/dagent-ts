import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
	DagentError,
	isDagentError,
	throwIfAborted,
} from "../protocol/index.js";
import {
	compareNames,
	SKILL_NAME_PATTERN,
	type SkillDocument,
	type SkillStore,
	type SkillSummary,
} from "./types.js";

export interface FsSkillStoreOptions {
	readonly roots: readonly string[];
	readonly maxFileBytes?: number;
	readonly maxResourcesPerSkill?: number;
}

function parseDocument(source: string, directory: string) {
	const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
		source,
	);
	if (!header?.[1])
		throw new DagentError("SKILL_ERROR", "Missing skill frontmatter");
	const fields = new Map<string, string>();
	for (const line of header[1].split(/\r?\n/)) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const field = /^([\w.-]+):[ \t]*(.*)$/.exec(line);
		if (!field?.[1])
			throw new DagentError("SKILL_ERROR", "Expected flat skill metadata");
		let value = field[2]?.trim() ?? "";
		if (value.startsWith('"') || value.startsWith("'")) {
			const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.exec(
				value,
			)?.[1];
			if (!quoted)
				throw new DagentError("SKILL_ERROR", "Unclosed skill metadata quote");
			const raw = quoted.slice(1, -1);
			value =
				value[0] === "'"
					? raw.replaceAll("''", "'")
					: raw.replace(
							/\\(["\\nrt])/g,
							(_, c: string) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c,
						);
		} else value = value.replace(/(?:^|\s)#.*$/, "").trimEnd();
		fields.set(field[1], value);
	}
	const name = fields.get("name") ?? directory;
	const description = fields.get("description");
	if (!SKILL_NAME_PATTERN.test(name) || !description?.trim())
		throw new DagentError(
			"SKILL_ERROR",
			"Invalid skill name or missing description",
		);
	fields.delete("name");
	fields.delete("description");
	const summary: SkillSummary = {
		name,
		description,
		...(fields.size ? { metadata: Object.fromEntries(fields) } : {}),
	};
	return { summary, content: source.slice(header[0].length).trim() };
}

function visible(name: string) {
	return name.length > 0 && !name.startsWith(".") && name !== "node_modules";
}
function checkRelative(relative: string) {
	if (
		relative.includes("\0") ||
		path.isAbsolute(relative) ||
		path.win32.isAbsolute(relative) ||
		!relative.split(/[/\\]/).every(visible)
	)
		throw new DagentError("BOUNDARY_VIOLATION", "Invalid skill path");
}
function ioFailure(cause: unknown): never {
	if (isDagentError(cause)) throw cause;
	throw new DagentError("SKILL_ERROR", "Cannot read skill files", { cause });
}

// Only a missing directory entry counts as absent. A failed realpath can be a dangling link.
async function resolveEntry(base: string, relative: string) {
	const target = path.join(base, relative);
	try {
		await lstat(target);
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new DagentError("BOUNDARY_VIOLATION", "Cannot access skill path", {
			cause,
		});
	}
	const resolved = await realpath(target).catch((cause) => {
		throw new DagentError("BOUNDARY_VIOLATION", "Unresolvable skill path", {
			cause,
		});
	});
	checkRelative(path.relative(base, resolved));
	return resolved;
}

export class FsSkillStore implements SkillStore {
	private readonly roots: readonly string[];
	private readonly maxFileBytes: number;
	private readonly maxResourcesPerSkill: number;

	constructor({
		roots,
		maxFileBytes = 256 * 1024,
		maxResourcesPerSkill = 100,
	}: FsSkillStoreOptions) {
		if (
			!Array.isArray(roots) ||
			!roots.length ||
			roots.some((root) => typeof root !== "string" || !root.trim()) ||
			![maxFileBytes, maxResourcesPerSkill].every(
				(n) => Number.isSafeInteger(n) && n > 0,
			)
		)
			throw new DagentError(
				"INVALID_ARGUMENT",
				"Invalid skill roots or limits",
			);
		this.roots = roots;
		this.maxFileBytes = maxFileBytes;
		this.maxResourcesPerSkill = maxResourcesPerSkill;
	}

	private async read(
		directory: string,
		relative: string,
		signal?: AbortSignal,
	) {
		throwIfAborted(signal);
		const resolved = await resolveEntry(directory, relative);
		if (!resolved) return undefined;
		const info = await stat(resolved);
		if (!info.isFile())
			throw new DagentError("SKILL_ERROR", "Expected a regular skill file");
		const limit = this.maxFileBytes;
		if (info.size > limit)
			throw new DagentError("SKILL_ERROR", "Skill file exceeds byte limit");
		const file = await open(
			resolved,
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
		try {
			const data = Buffer.allocUnsafe(limit + 1);
			let size = 0;
			while (size <= limit) {
				throwIfAborted(signal);
				const { bytesRead } = await file.read(data, size, data.length - size);
				if (!bytesRead) break;
				size += bytesRead;
			}
			throwIfAborted(signal);
			if (size > limit)
				throw new DagentError("SKILL_ERROR", "Skill file exceeds byte limit");
			const bytes = data.subarray(0, size);
			if (bytes.includes(0))
				throw new DagentError("SKILL_ERROR", "Binary skill file");
			try {
				return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			} catch (cause) {
				throw new DagentError("SKILL_ERROR", "Invalid UTF-8 skill file", {
					cause,
				});
			}
		} finally {
			await file.close();
		}
	}

	private async scan(signal?: AbortSignal, name?: string) {
		throwIfAborted(signal);
		if (name !== undefined && !SKILL_NAME_PATTERN.test(name))
			throw new DagentError("INVALID_ARGUMENT", "Invalid skill name");
		const summaries = new Map<string, SkillSummary>();
		let match:
			| { directory: string; summary: SkillSummary; content: string }
			| undefined;
		for (const root of this.roots) {
			const rootReal = await realpath(root);
			if (!(await stat(rootReal)).isDirectory())
				throw new DagentError("SKILL_ERROR", "Expected a skill root directory");
			const seen = new Set<string>();
			for (const entry of await readdir(rootReal, { withFileTypes: true })) {
				throwIfAborted(signal);
				if (
					!visible(entry.name) ||
					!(entry.isDirectory() || entry.isSymbolicLink())
				)
					continue;
				const directory = await resolveEntry(rootReal, entry.name);
				if (!directory || !(await stat(directory)).isDirectory()) continue;
				const source = await this.read(directory, "SKILL.md", signal);
				if (source === undefined) continue;
				const { summary, content } = parseDocument(source, entry.name);
				if (seen.has(summary.name))
					throw new DagentError("SKILL_ERROR", "Duplicate skill name in root");
				seen.add(summary.name);
				if (name === summary.name) match = { directory, summary, content };
				if (name === undefined && !summaries.has(summary.name))
					summaries.set(summary.name, summary);
			}
			if (match) break;
		}
		return { summaries, match };
	}

	private async resources(directory: string, signal?: AbortSignal) {
		const result: string[] = [];
		const limit = this.maxResourcesPerSkill;
		// Only descend through real directories. Sort before capping the listing.
		async function visit(relative: string) {
			throwIfAborted(signal);
			const entries = await readdir(path.join(directory, relative), {
				withFileTypes: true,
			});
			const names: string[] = [];
			for (const entry of entries) {
				if (!visible(entry.name)) continue;
				if (entry.isDirectory()) names.push(`${entry.name}/`);
				else if (entry.isFile()) names.push(entry.name);
				else if (entry.isSymbolicLink()) {
					// Omit unsafe links from listings. Explicit reads still report violations.
					const resolved = await resolveEntry(
						directory,
						relative + entry.name,
					).catch((cause) => {
						if (isDagentError(cause) && cause.code === "BOUNDARY_VIOLATION")
							return undefined;
						throw cause;
					});
					if (resolved && (await stat(resolved)).isFile())
						names.push(entry.name);
				}
			}
			for (const name of names.sort()) {
				if (result.length === limit) return;
				const resource = relative + name;
				if (name.endsWith("/")) await visit(resource);
				else if (resource !== "SKILL.md") result.push(resource);
			}
		}
		await visit("");
		return result;
	}

	async list(signal?: AbortSignal): Promise<readonly SkillSummary[]> {
		const { summaries } = await this.scan(signal).catch(ioFailure);
		return [...summaries.values()].sort(compareNames);
	}
	async get(
		name: string,
		signal?: AbortSignal,
	): Promise<SkillDocument | undefined> {
		const { match } = await this.scan(signal, name).catch(ioFailure);
		if (!match) return undefined;
		const resources = await this.resources(match.directory, signal).catch(
			ioFailure,
		);
		return { ...match.summary, content: match.content, resources };
	}
	async readResource(name: string, resourcePath: string, signal?: AbortSignal) {
		checkRelative(resourcePath);
		const { match } = await this.scan(signal, name).catch(ioFailure);
		if (!match) return undefined;
		return this.read(match.directory, resourcePath, signal).catch(ioFailure);
	}
}

export function createFsSkillStore(options: FsSkillStoreOptions) {
	return new FsSkillStore(options);
}
