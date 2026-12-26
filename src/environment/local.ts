import { spawn } from "node:child_process";
import { constants, realpathSync, statSync } from "node:fs";
import {
	glob,
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	DagentError,
	throwIfAborted,
	toDagentError,
} from "../protocol/index.js";
import {
	assertCommandAllowed,
	canonicalizeSafePath,
	isPathInside,
	sanitizeEnv,
	toPosixRelative,
} from "./boundary.js";
import { globRegex } from "./glob.js";
import {
	DEFAULT_EXEC_TIMEOUT_MS,
	DEFAULT_MAX_GLOB_RESULTS,
	DEFAULT_MAX_GREP_RESULTS,
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_MAX_READ_BYTES,
	DEFAULT_READ_LIMIT,
	type ExecOptions,
	type ExecResult,
	type ExecutionEnvironment,
	type GlobOptions,
	type GlobResult,
	type GrepMatch,
	type GrepOptions,
	type GrepResult,
	type LocalEnvironmentOptions,
	MAX_EXEC_TIMEOUT_MS,
	type ReadFileBytesOptions,
	type ReadFileBytesResult,
	type ReadFileOptions,
	type ReadFileResult,
	type StoreArtifactOptions,
	type WriteFileOptions,
	type WriteFileResult,
} from "./types.js";

function positive(value: number) {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new DagentError("INVALID_ARGUMENT", "Expected a positive integer");
	return value;
}
function lines(content: string) {
	return content === "" ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/);
}
function excluded(relative: string) {
	return relative
		.split(path.sep)
		.some((name) => name === ".git" || name === "node_modules");
}
function matcher(query: string, options: GrepOptions) {
	if (!query) throw new DagentError("INVALID_ARGUMENT", "Empty query");
	const pattern = options.isRegex
		? query
		: query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	try {
		return new RegExp(pattern, options.caseSensitive === false ? "i" : "");
	} catch (cause) {
		throw new DagentError("INVALID_ARGUMENT", "Invalid search pattern", {
			cause,
		});
	}
}
async function resolveMatch(root: string, file: string) {
	try {
		const resolved = await realpath(file);
		return isPathInside(root, resolved) ? resolved : undefined;
	} catch (cause) {
		if (
			["ELOOP", "ENOENT", "ENOTDIR"].includes(
				(cause as NodeJS.ErrnoException).code ?? "",
			)
		)
			return undefined;
		throw toDagentError(cause);
	}
}

export class LocalEnvironment implements ExecutionEnvironment {
	readonly workspaceRoot: string;
	private readonly config: LocalEnvironmentOptions;
	private readonly maxReadBytes: number;
	constructor(options: LocalEnvironmentOptions | string) {
		this.config =
			typeof options === "string"
				? { workspaceRoot: options }
				: {
						...options,
						blockedCommandPatterns: options.blockedCommandPatterns?.map(
							(pattern) => new RegExp(pattern),
						),
					};
		this.maxReadBytes = positive(
			this.config.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
		);
		try {
			this.workspaceRoot = realpathSync(this.config.workspaceRoot);
			if (!statSync(this.workspaceRoot).isDirectory())
				throw new Error("Not a directory");
		} catch (cause) {
			throw new DagentError("INVALID_ARGUMENT", "Invalid workspace root", {
				cause,
			});
		}
	}
	private async directory(input = ".") {
		const resolved = await canonicalizeSafePath(this.workspaceRoot, input, {
			allowMissing: false,
		});
		if (!(await stat(resolved)).isDirectory())
			throw new DagentError("INVALID_ARGUMENT", "Expected directory");
		return resolved;
	}
	/** Offset is a 1-based line number. */
	async readFile(
		file: string,
		{ offset = 1, limit = DEFAULT_READ_LIMIT, signal }: ReadFileOptions = {},
	): Promise<ReadFileResult> {
		positive(offset);
		positive(limit);
		const { data } = await this.readFileBytes(file, { signal });
		const all = lines(
			new TextDecoder("utf-8", { ignoreBOM: true }).decode(data),
		);
		const slice = all.slice(offset - 1, offset - 1 + limit);
		const nextOffset = offset + slice.length;
		const truncated = nextOffset <= all.length;
		return {
			content: slice.join("\n"),
			totalLines: all.length,
			truncated,
			...(truncated ? { nextOffset } : {}),
		};
	}
	async readFileBytes(
		file: string,
		{ maxBytes = this.maxReadBytes, signal }: ReadFileBytesOptions = {},
	): Promise<ReadFileBytesResult> {
		throwIfAborted(signal);
		positive(maxBytes);
		const resolved = await canonicalizeSafePath(this.workspaceRoot, file, {
			allowMissing: false,
		});
		const info = await stat(resolved);
		if (!info.isFile())
			throw new DagentError("INVALID_ARGUMENT", "Expected regular file");
		if (info.size > maxBytes)
			throw new DagentError("BOUNDARY_VIOLATION", "Read limit exceeded");
		const data = await readFile(resolved, { signal }).catch((cause) => {
			throw toDagentError(cause);
		});
		if (data.length > maxBytes)
			throw new DagentError("BOUNDARY_VIOLATION", "Read limit exceeded");
		return { data, byteLength: data.length };
	}
	async writeFile(
		file: string,
		content: string,
		{ signal }: WriteFileOptions = {},
	): Promise<WriteFileResult> {
		throwIfAborted(signal);
		const resolved = await canonicalizeSafePath(this.workspaceRoot, file, {
			allowMissing: true,
		});
		try {
			const dir = path.dirname(resolved);
			await mkdir(dir, { recursive: true });
			if (!isPathInside(this.workspaceRoot, await realpath(dir)))
				throw new DagentError("BOUNDARY_VIOLATION", "Unsafe write directory");
			await writeFile(resolved, content, {
				signal,
				flag:
					constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_TRUNC |
					constants.O_NOFOLLOW,
			});
			return {
				path: toPosixRelative(this.workspaceRoot, resolved),
				bytesWritten: Buffer.byteLength(content),
			};
		} catch (cause) {
			throw toDagentError(cause, "TOOL_EXECUTION");
		}
	}
	async glob(
		pattern: string,
		{ cwd, maxResults = DEFAULT_MAX_GLOB_RESULTS, signal }: GlobOptions = {},
	): Promise<GlobResult> {
		if (
			path.isAbsolute(pattern) ||
			pattern.includes("\0") ||
			pattern.split(/[\\/]/).includes("..")
		)
			throw new DagentError("BOUNDARY_VIOLATION", "Invalid workspace pattern");
		throwIfAborted(signal);
		positive(maxResults);
		const root = await this.directory(cwd);
		const paths = new Set<string>();
		for await (const entry of glob(pattern, {
			cwd: root,
			exclude: (relative) => excluded(relative),
		})) {
			throwIfAborted(signal);
			if (excluded(entry)) continue;
			const resolved = await resolveMatch(
				this.workspaceRoot,
				path.resolve(root, entry),
			);
			if (resolved) paths.add(toPosixRelative(this.workspaceRoot, resolved));
			if (paths.size > maxResults) break;
		}
		return {
			paths: [...paths].sort().slice(0, maxResults),
			truncated: paths.size > maxResults,
		};
	}
	async grep(query: string, options: GrepOptions = {}): Promise<GrepResult> {
		const { signal, maxResults = DEFAULT_MAX_GREP_RESULTS } = options;
		throwIfAborted(signal);
		positive(maxResults);
		const regex = matcher(query, options);
		const filter = options.glob ? globRegex(options.glob) : undefined;
		const root = this.workspaceRoot;
		const start = await canonicalizeSafePath(root, options.path ?? ".", {
			allowMissing: false,
		});
		const matches: GrepMatch[] = [];
		const visitedDirs = new Set<string>();
		const maxBytes = this.maxReadBytes;
		async function visit(file: string): Promise<void> {
			throwIfAborted(signal);
			const info = await stat(file);
			if (info.isDirectory()) {
				if (visitedDirs.has(file)) return;
				visitedDirs.add(file);
				for (const entry of (await readdir(file)).sort()) {
					throwIfAborted(signal);
					if (excluded(entry)) continue;
					const target = await resolveMatch(root, path.join(file, entry));
					if (target) await visit(target);
					if (matches.length > maxResults) return;
				}
				return;
			}
			if (!info.isFile() || info.size > maxBytes) return;
			const relative = toPosixRelative(root, file);
			if (filter && !filter.test(relative) && !filter.test(path.basename(file)))
				return;
			const data = await readFile(file, { signal });
			if (data.includes(0)) return;
			for (const [index, text] of lines(data.toString("utf8")).entries()) {
				throwIfAborted(signal);
				if (regex.test(text))
					matches.push({ path: relative, line: index + 1, text });
				if (matches.length > maxResults) return;
			}
		}
		await visit(start).catch((cause) => {
			throw toDagentError(cause);
		});
		return {
			matches: matches.slice(0, maxResults),
			truncated: matches.length > maxResults,
		};
	}
	async storeArtifact(
		name: string,
		content: string,
		{ signal }: StoreArtifactOptions = {},
	) {
		if (
			!name ||
			/[\\/]/.test(name) ||
			name.includes("\0") ||
			name === "." ||
			name === ".."
		)
			throw new DagentError("BOUNDARY_VIOLATION", "Invalid artifact name");
		const relative = `.dagent-artifacts/${name}`;
		await this.writeFile(relative, content, { signal });
		return relative;
	}
	async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
		const {
			signal,
			timeoutMs = this.config.defaultExecTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
			maxOutputBytes = this.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
		} = options;
		throwIfAborted(signal);
		assertCommandAllowed(command, this.config.blockedCommandPatterns);
		const cwd = await this.directory(options.cwd);
		if (!Number.isFinite(timeoutMs))
			throw new DagentError("INVALID_ARGUMENT", "Invalid timeout");
		const timeout = Math.max(
			1,
			Math.min(
				timeoutMs,
				positive(this.config.maxExecTimeoutMs ?? MAX_EXEC_TIMEOUT_MS),
			),
		);
		const env = sanitizeEnv(process.env, options.env);
		throwIfAborted(signal);
		return runProcess(
			this.config.shell ?? "/bin/sh",
			command,
			cwd,
			env,
			timeout,
			positive(maxOutputBytes),
			signal,
		);
	}
}

function runProcess(
	shell: string,
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
	budget: number,
	signal?: AbortSignal,
): Promise<ExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(shell, ["-c", command], {
			cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		function capture(stream: typeof child.stdout) {
			const decoder = new StringDecoder("utf8");
			let content = "";
			let truncated = false;
			function append(decoded: string) {
				for (const cp of decoded) {
					const bytes = Buffer.byteLength(cp);
					if (bytes > budget) {
						truncated = true;
						break;
					}
					budget -= bytes;
					content += cp;
				}
			}
			stream.on("data", (chunk: Buffer) => {
				if (!truncated) append(decoder.write(chunk));
			});
			return () => {
				// An interrupted process may leave a partial UTF-8 character.
				if (!truncated && decoder.end()) truncated = true;
				return {
					content: truncated ? `${content}\n[truncated]` : content,
					truncated,
				};
			};
		}
		const stdout = capture(child.stdout);
		const stderr = capture(child.stderr);
		let timedOut = false;
		let terminating = false;
		let escalation: NodeJS.Timeout | undefined;
		let failure: unknown;
		function kill(sig: NodeJS.Signals | 0) {
			if (child.pid === undefined) return false;
			try {
				return process.kill(-child.pid, sig);
			} catch (cause) {
				if ((cause as NodeJS.ErrnoException).code !== "ESRCH") failure = cause;
				return false;
			}
		}
		function terminateProcessGroup() {
			if (terminating || child.pid === undefined) return;
			terminating = true;
			if (kill("SIGTERM")) {
				escalation = setTimeout(() => {
					kill("SIGKILL");
					escalation = undefined;
				}, 500);
				escalation.unref();
			}
		}
		const timer = setTimeout(() => {
			timedOut = true;
			terminateProcessGroup();
		}, timeout);
		signal?.addEventListener("abort", terminateProcessGroup, { once: true });
		child.on("error", (cause) => {
			failure = cause;
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", terminateProcessGroup);
			// Descendants can close their pipes and outlive the shell.
			if (escalation) {
				clearTimeout(escalation);
				if (kill(0)) kill("SIGKILL");
			}
			if (signal?.aborted) {
				reject(
					new DagentError("ABORTED", "Command aborted", {
						cause: signal.reason,
					}),
				);
				return;
			}
			if (failure) {
				reject(
					new DagentError("TOOL_EXECUTION", "Command failed", {
						cause: failure,
					}),
				);
				return;
			}
			const out = stdout(),
				err = stderr();
			resolve({
				exitCode: code ?? -1,
				stdout: out.content,
				stderr: err.content,
				truncated: out.truncated || err.truncated,
				timedOut,
			});
		});
	});
}
