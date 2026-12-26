import {
	type CallToolResult,
	Client,
	DEFAULT_REQUEST_TIMEOUT_MSEC,
	type Tool as RemoteTool,
	SdkError,
	SdkErrorCode,
} from "@modelcontextprotocol/client";
import {
	aggregateErrors,
	DagentError,
	type ImagePart,
	isDagentError,
	type MediaService,
	type TextPart,
	throwIfAborted,
} from "../protocol/index.js";
import {
	TOOL_NAME_PATTERN,
	type Tool,
	type ToolExecutionContext,
	type ToolProvider,
	type ToolResultOutput,
} from "../tools/index.js";
import {
	createTransport,
	type McpToolProviderConfig,
	validateConfig,
} from "./transport.js";

export type { McpToolProviderConfig, McpTransportConfig } from "./transport.js";

type Args = Record<string, unknown>;
function parseArgs(rawJson: string): Args {
	let value: unknown;
	try {
		value = JSON.parse(rawJson);
	} catch (cause) {
		throw new DagentError("INVALID_ARGUMENT", "Invalid MCP arguments", {
			cause,
		});
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new DagentError(
			"INVALID_ARGUMENT",
			"MCP arguments must be an object",
		);
	return value as Args;
}

function mcpFailure(cause: unknown) {
	if (cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout)
		return new DagentError("TIMEOUT", "MCP request timed out", { cause });
	return new DagentError("MCP_ERROR", "MCP request failed", { cause });
}

async function output(
	result: CallToolResult,
	media?: MediaService,
): Promise<ToolResultOutput> {
	const content: (TextPart | ImagePart)[] = [];
	function text(value: string) {
		content.push({ type: "text", text: value });
	}
	async function image(data: string, mimeType: string) {
		if (media)
			content.push(await media.register(Buffer.from(data, "base64"), mimeType));
		else text(`[image omitted (${mimeType}, media service unavailable)]`);
	}
	for (const block of result.content) {
		switch (block.type) {
			case "text":
				text(block.text);
				break;
			case "image":
				await image(block.data, block.mimeType);
				break;
			case "resource": {
				const resource = block.resource;
				if ("text" in resource) text(resource.text);
				else if (resource.mimeType?.startsWith("image/"))
					await image(resource.blob, resource.mimeType);
				else text(`[binary resource: ${resource.mimeType ?? "unknown type"}]`);
				break;
			}
			case "resource_link":
				text(`[resource: ${block.name}]`);
				break;
			case "audio":
				text(`[audio: ${block.mimeType}]`);
				break;
		}
	}
	if (!content.length && result.structuredContent !== undefined)
		text(JSON.stringify(result.structuredContent));
	return { content, isError: result.isError };
}

function disconnected() {
	return new DagentError("INVALID_STATE", "MCP provider is disconnected");
}

// Client.connect() starts close() without awaiting it on handshake failure.
// Share that cleanup with the provider so it can await and report the same failure.
class McpClient extends Client {
	private closing?: Promise<void>;
	override close(): Promise<void> {
		this.closing ??= super.close();
		return this.closing;
	}
}

export class McpToolProvider implements ToolProvider {
	readonly id: string;
	private readonly config: McpToolProviderConfig;
	private client?: Client;
	private loading?: Promise<readonly Tool[]>;
	private cancelLoad?: () => Promise<void>;
	private closing?: Promise<void>;
	private available: number;
	private readonly waiting = new Set<PromiseWithResolvers<void>>();

	constructor(config: McpToolProviderConfig) {
		validateConfig(config);
		this.config = config;
		this.id = config.id;
		this.available = config.maxConcurrency ?? 4;
	}

	loadTools(): Promise<readonly Tool[]> {
		if (this.closing) return Promise.reject(disconnected());
		this.loading ??= this.load().catch((error) => {
			this.loading = undefined;
			throw error;
		});
		return this.loading;
	}

	private async load(): Promise<readonly Tool[]> {
		const {
			clientInfo,
			connectTimeoutMs: timeout = DEFAULT_REQUEST_TIMEOUT_MSEC,
			transport,
		} = this.config;
		const client = new McpClient(
			clientInfo ?? { name: "dagent-ts", version: "0.1.0" },
		);
		client.onclose = () => {
			if (this.client === client) {
				this.client = undefined;
				this.rejectWaiters();
			}
		};
		// SDK request timeouts do not cover waiting for the initial SSE endpoint.
		const stop = Promise.withResolvers<never>();
		let stopped: DagentError | undefined;
		const cancel = (error: DagentError) => {
			stopped = error;
			stop.reject(error);
		};
		this.cancelLoad = () => {
			cancel(disconnected());
			return client.close();
		};
		const timer = setTimeout(
			() => cancel(new DagentError("TIMEOUT", "MCP discovery timed out")),
			timeout,
		);
		async function connect() {
			const channel = await createTransport(transport);
			// A custom factory may resolve after its deadline, before Client owns it.
			if (stopped) return channel.close();
			await client.connect(channel, { timeout });
		}
		try {
			await Promise.race([connect(), stop.promise]);
			const { tools } = await Promise.race([
				client.listTools(undefined, { timeout }),
				stop.promise,
			]);
			const names = new Set<string>();
			const mapped = tools.map((remote) => this.tool(remote, names));
			if (!client.transport || this.closing) throw disconnected();
			this.client = client;
			return mapped;
		} catch (cause) {
			const error = cause instanceof DagentError ? cause : mcpFailure(cause);
			try {
				await client.close();
			} catch (cleanup) {
				throw aggregateErrors(
					[error, cleanup],
					"MCP loading and cleanup failed",
					"MCP_ERROR",
				);
			}
			throw error;
		} finally {
			clearTimeout(timer);
			this.cancelLoad = undefined;
		}
	}

	private tool(remote: RemoteTool, names: Set<string>): Tool<Args> {
		const { namePrefix = "", parallelSafeTools, needsApproval } = this.config;
		const remoteName = remote.name;
		const name = namePrefix + remoteName;
		if (!TOOL_NAME_PATTERN.test(name) || names.has(name))
			throw new DagentError("MCP_ERROR", "Invalid or duplicate MCP tool name");
		names.add(name);
		if (remote.inputSchema?.type !== "object")
			throw new DagentError("MCP_ERROR", "Invalid MCP tool schema");
		const { $schema, ...inputSchema } = remote.inputSchema;
		return {
			name,
			description: remote.description ?? remoteName,
			inputSchema,
			parallelSafe: parallelSafeTools?.includes(name) ?? false,
			needsApproval:
				typeof needsApproval === "boolean"
					? needsApproval
					: needsApproval?.includes(name),
			parseArgs,
			execute: (input, ctx) => this.execute(remoteName, input, ctx),
		};
	}

	private async acquire(signal: AbortSignal) {
		throwIfAborted(signal);
		if (this.available > 0) {
			this.available--;
			return;
		}
		const waiter = Promise.withResolvers<void>();
		const abort = () => {
			if (this.waiting.delete(waiter))
				waiter.reject(
					new DagentError("ABORTED", "MCP call cancelled", {
						cause: signal.reason,
					}),
				);
		};
		this.waiting.add(waiter);
		signal.addEventListener("abort", abort, { once: true });
		try {
			await waiter.promise;
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}
	private release() {
		const next = this.waiting.values().next().value;
		if (!next) this.available++;
		else {
			this.waiting.delete(next);
			next.resolve();
		}
	}
	private rejectWaiters() {
		for (const waiter of this.waiting) waiter.reject(disconnected());
		this.waiting.clear();
	}

	private async execute(
		name: string,
		input: Args,
		{ signal, media }: ToolExecutionContext,
	) {
		if (!this.client || this.closing) throw disconnected();
		await this.acquire(signal);
		try {
			throwIfAborted(signal);
			if (!this.client || this.closing) throw disconnected();
			const result = await this.client.callTool(
				{ name, arguments: input },
				{ signal, timeout: this.config.callTimeoutMs },
			);
			throwIfAborted(signal);
			return await output(result, media);
		} catch (cause) {
			throwIfAborted(signal);
			if (
				isDagentError(cause) &&
				(cause.code === "INVALID_STATE" || cause.code === "MEDIA_ERROR")
			)
				throw cause;
			throw mcpFailure(cause);
		} finally {
			this.release();
		}
	}

	dispose(): Promise<void> {
		this.closing ??= Promise.resolve().then(() => {
			this.rejectWaiters();
			// Share cleanup with a pending load, leaving its discovery error to loadTools().
			const cleanup = this.cancelLoad?.() ?? this.client?.close();
			this.loading = undefined;
			this.client = undefined;
			return cleanup;
		});
		return this.closing;
	}
}

export function createMcpToolProvider(config: McpToolProviderConfig) {
	return new McpToolProvider(config);
}
