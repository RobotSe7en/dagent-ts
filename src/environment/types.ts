export interface GrepMatch {
	readonly path: string;
	readonly line: number;
	readonly text: string;
}
export interface ReadFileOptions {
	readonly offset?: number;
	readonly limit?: number;
	readonly signal?: AbortSignal;
}
export interface ReadFileResult {
	readonly content: string;
	readonly totalLines: number;
	readonly truncated: boolean;
	readonly nextOffset?: number;
}
export interface ReadFileBytesOptions {
	readonly maxBytes?: number;
	readonly signal?: AbortSignal;
}
export interface ReadFileBytesResult {
	readonly data: Uint8Array;
	readonly byteLength: number;
}
export interface WriteFileOptions {
	readonly signal?: AbortSignal;
}
export interface WriteFileResult {
	readonly path: string;
	readonly bytesWritten: number;
}
export interface GlobOptions {
	readonly cwd?: string;
	readonly maxResults?: number;
	readonly signal?: AbortSignal;
}
export interface GlobResult {
	readonly paths: readonly string[];
	readonly truncated: boolean;
}
export interface GrepOptions {
	readonly path?: string;
	readonly glob?: string;
	readonly isRegex?: boolean;
	readonly caseSensitive?: boolean;
	readonly maxResults?: number;
	readonly signal?: AbortSignal;
}
export interface GrepResult {
	readonly matches: readonly GrepMatch[];
	readonly truncated: boolean;
}
export interface ExecOptions {
	readonly cwd?: string;
	readonly timeoutMs?: number;
	readonly maxOutputBytes?: number;
	readonly env?: Readonly<Record<string, string>>;
	readonly signal?: AbortSignal;
}
export interface ExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly truncated: boolean;
}
export interface StoreArtifactOptions {
	readonly signal?: AbortSignal;
}
export interface ExecutionEnvironment {
	readonly workspaceRoot: string;
	readFile(path: string, options?: ReadFileOptions): Promise<ReadFileResult>;
	readFileBytes(
		path: string,
		options?: ReadFileBytesOptions,
	): Promise<ReadFileBytesResult>;
	writeFile(
		path: string,
		content: string,
		options?: WriteFileOptions,
	): Promise<WriteFileResult>;
	glob(pattern: string, options?: GlobOptions): Promise<GlobResult>;
	grep(query: string, options?: GrepOptions): Promise<GrepResult>;
	exec(command: string, options?: ExecOptions): Promise<ExecResult>;
	storeArtifact(
		name: string,
		content: string,
		options?: StoreArtifactOptions,
	): Promise<string>;
	dispose?(): Promise<void>;
}

export const DEFAULT_READ_LIMIT = 200;
export const DEFAULT_MAX_READ_BYTES = 256 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
export const DEFAULT_MAX_GLOB_RESULTS = 200;
export const DEFAULT_MAX_GREP_RESULTS = 200;

export interface LocalEnvironmentOptions {
	readonly workspaceRoot: string;
	readonly maxReadBytes?: number;
	readonly defaultExecTimeoutMs?: number;
	readonly maxExecTimeoutMs?: number;
	readonly maxOutputBytes?: number;
	readonly blockedCommandPatterns?: readonly RegExp[];
	readonly shell?: string;
}
