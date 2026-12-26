import {
	SSEClientTransport,
	StreamableHTTPClientTransport,
	type Transport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DagentError } from "../protocol/index.js";
import { TOOL_NAME_PATTERN } from "../tools/index.js";

interface HttpConfig {
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly fetch?: typeof fetch;
}

export type McpTransportConfig =
	| {
			readonly type: "stdio";
			readonly command: string;
			readonly args?: readonly string[];
			readonly env?: Readonly<Record<string, string>>;
			readonly cwd?: string;
			readonly stderr?: "inherit" | "ignore";
	  }
	| (HttpConfig & { readonly type: "streamable-http" })
	| (HttpConfig & { readonly type: "sse" })
	| {
			readonly type: "custom";
			readonly create: () => Transport | Promise<Transport>;
	  };

export interface McpToolProviderConfig {
	readonly id: string;
	readonly transport: McpTransportConfig;
	readonly namePrefix?: string;
	/** Both policy lists use the final, prefixed tool names. */
	readonly parallelSafeTools?: readonly string[];
	readonly needsApproval?: boolean | readonly string[];
	readonly maxConcurrency?: number;
	/** Total time for transport startup, handshake and all discovery pages. */
	readonly connectTimeoutMs?: number;
	readonly callTimeoutMs?: number;
	readonly clientInfo?: { readonly name: string; readonly version: string };
}

function nonempty(value: string) {
	return typeof value === "string" && value.trim().length > 0;
}
function validNames(names?: readonly string[]) {
	return (
		names === undefined ||
		(Array.isArray(names) &&
			names.every(
				(name) => typeof name === "string" && TOOL_NAME_PATTERN.test(name),
			))
	);
}
function validMap(values?: Readonly<Record<string, string>>) {
	return (
		values === undefined ||
		(values !== null &&
			typeof values === "object" &&
			!Array.isArray(values) &&
			Object.values(values).every((value) => typeof value === "string"))
	);
}
function validTransport(t: McpTransportConfig) {
	switch (t?.type) {
		case "stdio":
			return (
				nonempty(t.command) &&
				(t.args === undefined ||
					(Array.isArray(t.args) &&
						t.args.every((arg) => typeof arg === "string"))) &&
				validMap(t.env) &&
				(t.cwd === undefined || nonempty(t.cwd)) &&
				(t.stderr === undefined ||
					t.stderr === "inherit" ||
					t.stderr === "ignore")
			);
		case "sse":
		case "streamable-http": {
			const url = typeof t.url === "string" && URL.parse(t.url);
			return (
				url &&
				(url.protocol === "http:" || url.protocol === "https:") &&
				validMap(t.headers) &&
				(t.fetch === undefined || typeof t.fetch === "function")
			);
		}
		case "custom":
			return typeof t.create === "function";
		default:
			return false;
	}
}
export function validateConfig(config: McpToolProviderConfig) {
	const {
		namePrefix,
		parallelSafeTools,
		needsApproval,
		maxConcurrency,
		connectTimeoutMs,
		callTimeoutMs,
		clientInfo,
	} = config;
	if (
		!nonempty(config.id) ||
		!validTransport(config.transport) ||
		(namePrefix !== undefined &&
			(typeof namePrefix !== "string" ||
				(namePrefix !== "" && !TOOL_NAME_PATTERN.test(namePrefix)))) ||
		!validNames(parallelSafeTools) ||
		(typeof needsApproval !== "boolean" && !validNames(needsApproval)) ||
		(maxConcurrency !== undefined &&
			(!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)) ||
		[connectTimeoutMs, callTimeoutMs].some(
			(ms) =>
				ms !== undefined &&
				(!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647),
		) ||
		(clientInfo !== undefined &&
			(!nonempty(clientInfo?.name) || !nonempty(clientInfo.version)))
	)
		throw new DagentError(
			"INVALID_ARGUMENT",
			"Invalid MCP provider configuration",
		);
}
export function createTransport(
	config: McpTransportConfig,
): Transport | Promise<Transport> {
	switch (config.type) {
		case "custom":
			return config.create();
		case "stdio":
			return new StdioClientTransport({
				...config,
				args: config.args?.slice(),
			});
		case "streamable-http":
		case "sse": {
			const TransportClass =
				config.type === "sse"
					? SSEClientTransport
					: StreamableHTTPClientTransport;
			return new TransportClass(new URL(config.url), {
				requestInit: { headers: config.headers },
				fetch: config.fetch,
			});
		}
	}
}
