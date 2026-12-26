import {
	DEFAULT_MAX_GLOB_RESULTS,
	DEFAULT_MAX_GREP_RESULTS,
	DEFAULT_MAX_READ_BYTES,
	DEFAULT_READ_LIMIT,
	type ExecOptions,
	type ExecResult,
	type ExecutionEnvironment,
} from "../environment/index.js";
import { DagentError, throwIfAborted } from "../protocol/index.js";

export interface MemoryEnvironmentOptions {
	readonly maxReadBytes?: number;
	readonly exec?: (
		command: string,
		options: ExecOptions,
	) => ExecResult | Promise<ExecResult>;
	readonly dispose?: () => void | Promise<void>;
}

function normalize(path: string) {
	const parts: string[] = [];
	if (path.includes("\0") || /^(?:[\\/]|[A-Za-z]:)/.test(path))
		throw new DagentError("BOUNDARY_VIOLATION", "Invalid workspace path");
	for (const segment of path.split(/[\\/]/)) {
		if (segment === "..") {
			if (!parts.pop())
				throw new DagentError("BOUNDARY_VIOLATION", "Workspace traversal");
		} else if (segment && segment !== ".") parts.push(segment);
	}
	return parts.join("/");
}
function escapePattern(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function globRegex(pattern: string) {
	let source = "";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern.charAt(i);
		if (char === "*" && pattern[i + 1] === "*") {
			i++;
			if (pattern[i + 1] === "/") {
				source += "(?:.*/)?";
				i++;
			} else source += ".*";
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += escapePattern(char);
	}
	return new RegExp(`^${source}$`);
}
function positive(n: number) {
	if (!Number.isSafeInteger(n) || n < 1)
		throw new DagentError("INVALID_ARGUMENT", "Expected a positive integer");
}
function lines(data: Uint8Array) {
	return data.length
		? new TextDecoder("utf-8", { ignoreBOM: true })
				.decode(data)
				.replace(/\r?\n$/, "")
				.split(/\r?\n/)
		: [];
}
export function createMemoryEnvironment(
	files: Readonly<Record<string, string | Uint8Array>> = {},
	options: MemoryEnvironmentOptions = {},
): ExecutionEnvironment {
	const encoder = new TextEncoder();
	const store = new Map<string, Uint8Array>();
	const maxRead = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
	positive(maxRead);
	const directories = new Set([""]);
	function put(name: string, content: string | Uint8Array) {
		const path = normalize(name);
		if (directories.has(path))
			throw new DagentError("INVALID_ARGUMENT", "Expected file path");
		const parts = path.split("/");
		const parents = parts
			.slice(1)
			.map((_, i) => parts.slice(0, i + 1).join("/"));
		if (parents.some((p) => store.has(p)))
			throw new DagentError("INVALID_ARGUMENT", "Invalid parent");
		for (const parent of parents) directories.add(parent);
		const data =
			typeof content === "string"
				? encoder.encode(content)
				: new Uint8Array(content);
		store.set(path, data);
		return { path, bytesWritten: data.length };
	}
	for (const [name, data] of Object.entries(files)) put(name, data);
	function entries(root: string, includeDirs = false) {
		if (!directories.has(root))
			throw new DagentError("INVALID_ARGUMENT", "Expected directory");
		const prefix = root ? `${root}/` : "";
		return [...store.keys(), ...(includeDirs ? directories : [])]
			.filter(
				(name) =>
					name !== root &&
					name.startsWith(prefix) &&
					!name.split("/").some((p) => p === ".git" || p === "node_modules"),
			)
			.sort();
	}
	return {
		workspaceRoot: "/",
		async readFileBytes(name, { signal, maxBytes = maxRead } = {}) {
			throwIfAborted(signal);
			positive(maxBytes);
			const data = store.get(normalize(name));
			if (!data)
				throw new DagentError("INVALID_ARGUMENT", "Expected regular file");
			if (data.length > maxBytes)
				throw new DagentError("BOUNDARY_VIOLATION", "Read limit exceeded");
			return { data: data.slice(), byteLength: data.length };
		},
		async readFile(
			name,
			{ offset = 1, limit = DEFAULT_READ_LIMIT, signal } = {},
		) {
			positive(offset);
			positive(limit);
			const all = lines((await this.readFileBytes(name, { signal })).data);
			const slice = all.slice(offset - 1, offset - 1 + limit);
			const nextOffset = offset + slice.length;
			const truncated = nextOffset <= all.length;
			return {
				content: slice.join("\n"),
				totalLines: all.length,
				truncated,
				...(truncated ? { nextOffset } : {}),
			};
		},
		async writeFile(name, content, { signal } = {}) {
			throwIfAborted(signal);
			return put(name, content);
		},
		async glob(
			pattern,
			{ cwd = ".", maxResults = DEFAULT_MAX_GLOB_RESULTS, signal } = {},
		) {
			throwIfAborted(signal);
			positive(maxResults);
			const root = normalize(cwd);
			const regex = globRegex(normalize(pattern));
			const paths: string[] = [];
			for (const path of entries(root, true)) {
				throwIfAborted(signal);
				if (regex.test(path.slice(root ? root.length + 1 : 0)))
					paths.push(path);
				if (paths.length > maxResults) break;
			}
			return {
				paths: paths.slice(0, maxResults),
				truncated: paths.length > maxResults,
			};
		},
		async grep(
			query,
			{
				path = ".",
				glob,
				isRegex,
				caseSensitive,
				maxResults = DEFAULT_MAX_GREP_RESULTS,
				signal,
			} = {},
		) {
			throwIfAborted(signal);
			positive(maxResults);
			if (!query) throw new DagentError("INVALID_ARGUMENT", "Empty query");
			let regex: RegExp;
			try {
				regex = new RegExp(
					isRegex ? query : escapePattern(query),
					caseSensitive === false ? "i" : "",
				);
			} catch (cause) {
				throw new DagentError("INVALID_ARGUMENT", "Invalid search pattern", {
					cause,
				});
			}
			const filter = glob ? globRegex(glob) : undefined;
			const root = normalize(path);
			const matches = [];
			for (const name of store.has(root) ? [root] : entries(root)) {
				throwIfAborted(signal);
				if (
					filter &&
					!filter.test(name) &&
					!filter.test(name.split("/").at(-1) ?? "")
				)
					continue;
				const data = store.get(name);
				if (!data || data.length > maxRead || data.includes(0)) continue;
				for (const [index, text] of lines(data).entries()) {
					if (regex.test(text))
						matches.push({ path: name, line: index + 1, text });
					if (matches.length > maxResults)
						return { matches: matches.slice(0, maxResults), truncated: true };
				}
			}
			return { matches, truncated: false };
		},
		async exec(command, input = {}) {
			throwIfAborted(input.signal);
			if (!options.exec)
				throw new DagentError("TOOL_EXECUTION", "Missing memory exec hook");
			const result = await options.exec(command, input);
			throwIfAborted(input.signal);
			return result;
		},
		async storeArtifact(name, content, input) {
			if (
				!name ||
				/[\\/]/.test(name) ||
				name.includes("\0") ||
				name === "." ||
				name === ".."
			)
				throw new DagentError("BOUNDARY_VIOLATION", "Invalid artifact name");
			return (await this.writeFile(`.dagent-artifacts/${name}`, content, input))
				.path;
		},
		async dispose() {
			await options.dispose?.();
		},
	};
}
