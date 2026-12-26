import assert from "node:assert/strict";
import {
	InMemoryTransport,
	isJSONRPCRequest,
	type JSONRPCRequest,
	type Transport,
} from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import {
	createMediaService,
	createRunner,
	type ToolExecutionContext,
} from "../src/index.js";
import {
	createMcpToolProvider,
	McpToolProvider,
	type McpToolProviderConfig,
} from "../src/mcp/index.js";
import {
	createMemoryEnvironment,
	createMockProvider,
} from "../src/testing/index.js";
import { call, drain } from "./runtime-helpers.js";

const ctx: ToolExecutionContext = {
	env: createMemoryEnvironment(),
	toolCallId: "id",
	signal: new AbortController().signal,
};
const definition = (name: string) => ({
	name,
	inputSchema: {
		type: "object",
		$schema: "https://json-schema.org/draft-07/schema#",
	},
});
const ok = { content: [{ type: "text", text: "done" }] };
function initialized(request: JSONRPCRequest) {
	return {
		protocolVersion: request.params?.protocolVersion,
		capabilities: { tools: {} },
		serverInfo: { name: "test", version: "1" },
	};
}

function pair(
	handle: (req: JSONRPCRequest) => Record<string, unknown> | undefined,
) {
	const [local, server] = InMemoryTransport.createLinkedPair();
	const closed = vi.fn();
	server.onclose = closed;
	const reply = (req: JSONRPCRequest, result: Record<string, unknown>) =>
		server.send({ jsonrpc: "2.0", id: req.id, result });
	server.onmessage = (message) => {
		if (!isJSONRPCRequest(message)) return;
		const result =
			message.method === "initialize" ? initialized(message) : handle(message);
		if (result) void reply(message, result);
	};
	return { local, server, closed, reply };
}
function providerFor(
	local: Transport,
	options: Partial<McpToolProviderConfig> = {},
) {
	return createMcpToolProvider({
		id: "test",
		transport: { type: "custom", create: () => local },
		...options,
	});
}

it("validates configuration before touching the transport", () => {
	const create = vi.fn(() => new InMemoryTransport());
	const bad: Partial<McpToolProviderConfig>[] = [
		{ id: " " },
		{ namePrefix: "invalid." },
		{ maxConcurrency: 0 },
		{ maxConcurrency: 1.5 },
		{ connectTimeoutMs: NaN },
		{ callTimeoutMs: -1 },
		{ callTimeoutMs: 2 ** 31 },
		{ parallelSafeTools: ["bad name"] },
		{ needsApproval: [""] },
		{ clientInfo: { name: "", version: "1" } },
		{ transport: { type: "stdio", command: " " } },
		{ transport: { type: "sse", url: "bad url" } },
		{ transport: { type: "streamable-http", url: "file:///tmp" } },
	];
	for (const option of bad)
		expect(
			() =>
				new McpToolProvider({
					id: "test",
					transport: { type: "custom", create },
					...option,
				}),
		).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
	expect(create).not.toHaveBeenCalled();
});

it("shares discovery, aggregates pages, applies policy to exported names and calls original names", async () => {
	const requests: JSONRPCRequest[] = [];
	const { local, closed } = pair((req) => {
		requests.push(req);
		if (req.method === "tools/list")
			return req.params?.cursor
				? { tools: [{ ...definition("p_read"), description: "other" }] }
				: { tools: [definition("read")], nextCursor: "next" };
		return ok;
	});
	const mcp = providerFor(local, {
		namePrefix: "p_",
		parallelSafeTools: ["p_read"],
		needsApproval: ["p_read"],
	});
	const loading = mcp.loadTools();
	expect(mcp.loadTools()).toBe(loading);
	const tools = await loading;
	expect(await mcp.loadTools()).toBe(tools);
	expect(tools).toMatchObject([
		{
			name: "p_read",
			description: "read",
			parallelSafe: true,
			needsApproval: true,
		},
		{
			name: "p_p_read",
			description: "other",
			parallelSafe: false,
			needsApproval: false,
		},
	]);
	const tool = tools[0];
	assert(tool);
	expect(tool.inputSchema).toEqual({ type: "object" });
	for (const raw of ["{", "null", "[]", "true", "1", '"x"'])
		expect(() => tool.parseArgs(raw)).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	local.onerror?.(new Error("non-fatal diagnostic"));
	await expect(
		tool.execute(tool.parseArgs('{"x":1}'), ctx),
	).resolves.toMatchObject(ok);
	expect(requests).toMatchObject([
		{ method: "tools/list" },
		{ method: "tools/list", params: { cursor: "next" } },
		{ method: "tools/call", params: { name: "read", arguments: { x: 1 } } },
	]);
	const closing = mcp.dispose();
	expect(mcp.dispose()).toBe(closing);
	await closing;
	expect(closed).toHaveBeenCalledOnce();
	await expect(tool.execute({}, ctx)).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
	await expect(mcp.loadTools()).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
});

it.each(
	[
		[definition("bad.name")],
		[definition("same"), definition("same")],
		[{ name: "bad", inputSchema: { type: "string" } }],
	].map((tools) => ({ tools })),
)(
	"cleans up invalid discovery and permits retry for $tools",
	async ({ tools }) => {
		const bad = pair(() => ({ tools }));
		const good = pair(() => ({ tools: [definition("fixed")] }));
		const create = vi
			.fn()
			.mockResolvedValueOnce(bad.local)
			.mockResolvedValueOnce(good.local);
		const mcp = new McpToolProvider({
			id: "retry",
			transport: { type: "custom", create },
		});
		await expect(mcp.loadTools()).rejects.toMatchObject({ code: "MCP_ERROR" });
		expect(bad.closed).toHaveBeenCalledOnce();
		const [tool] = await mcp.loadTools();
		assert(tool);
		expect(tool).toMatchObject({ name: "fixed", parallelSafe: false });
		await good.server.close();
		await expect(tool.execute({}, ctx)).rejects.toMatchObject({
			code: "INVALID_STATE",
		});
		await mcp.dispose();
		expect(good.closed).toHaveBeenCalledOnce();
	},
);

it.each(["start", "handshake"])(
	"awaits one close and preserves both errors after %s fails",
	async (phase) => {
		const failure = new Error(phase);
		const cleanup = new Error("cleanup");
		const close = vi.fn(async () => {
			throw cleanup;
		});
		const fail = async () => {
			throw failure;
		};
		const mcp = providerFor({
			start: phase === "start" ? fail : async () => undefined,
			close,
			send: fail,
		});
		await expect(mcp.loadTools()).rejects.toMatchObject({
			name: "AggregateError",
			errors: [{ code: "MCP_ERROR", cause: failure }, cleanup],
		});
		await mcp.dispose();
		expect(close).toHaveBeenCalledOnce();
	},
);

it.each([false, true])(
	"dispose observes only cleanup during a failed load (close fails: %s)",
	async (fails) => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const failure = new Error("start failed");
		const cleanup = new Error("close failed");
		const close = vi.fn(() => {
			started.resolve();
			return finish.promise;
		});
		const mcp = providerFor({
			start: async () => {
				throw failure;
			},
			send: vi.fn(),
			close,
		});
		const load = mcp.loadTools();
		await started.promise;
		const results = Promise.allSettled([load, mcp.dispose()]);
		if (fails) finish.reject(cleanup);
		else finish.resolve();
		const [loaded, disposed] = await results;
		const error = { code: "MCP_ERROR", cause: failure };
		expect(loaded).toMatchObject({
			status: "rejected",
			reason: fails ? { errors: [error, cleanup] } : error,
		});
		expect(disposed).toEqual(
			fails
				? { status: "rejected", reason: cleanup }
				: { status: "fulfilled", value: undefined },
		);
		expect(close).toHaveBeenCalledOnce();
	},
);

it("uses one discovery deadline across pages", async () => {
	vi.useFakeTimers();
	let pages = 0;
	const { local, reply, closed } = pair((request) => {
		if (++pages === 1)
			setTimeout(() => {
				void reply(request, { tools: [definition("one")], nextCursor: "two" });
			}, 60);
		return undefined;
	});
	const mcp = providerFor(local, { connectTimeoutMs: 100 });
	try {
		const timedOut = expect(mcp.loadTools()).rejects.toMatchObject({
			code: "TIMEOUT",
		});
		await vi.advanceTimersByTimeAsync(100);
		expect(pages).toBe(2);
		expect(closed).toHaveBeenCalledOnce();
		await timedOut;
	} finally {
		vi.useRealTimers();
		await mcp.dispose();
	}
});

it("bounds requests across tools, removes cancelled waiters and passes permits in order", async () => {
	const pending: JSONRPCRequest[] = [];
	const ready = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const { local, reply } = pair((req) => {
		if (req.method === "tools/list")
			return { tools: [definition("a"), definition("b")] };
		pending.push(req);
		if (pending.length === 2) ready.resolve();
		if (pending.length === 3) next.resolve();
		return undefined;
	});
	const mcp = providerFor(local, {
		maxConcurrency: 2,
		parallelSafeTools: ["a", "b"],
	});
	const [a, b] = await mcp.loadTools();
	assert(a && b);
	const first = a.execute({ id: 1 }, ctx);
	const second = b.execute({ id: 2 }, ctx);
	const controller = new AbortController();
	const queued = b.execute({ id: 3 }, { ...ctx, signal: controller.signal });
	const last = a.execute({ id: 4 }, ctx);
	await ready.promise;
	expect(pending).toHaveLength(2);
	controller.abort();
	await expect(queued).rejects.toMatchObject({ code: "ABORTED" });
	assert(pending[0]);
	await reply(pending[0], ok);
	await next.promise;
	expect(pending.map((req) => req.params?.arguments)).toEqual([
		{ id: 1 },
		{ id: 2 },
		{ id: 4 },
	]);
	assert(pending[1] && pending[2]);
	await reply(pending[1], ok);
	await reply(pending[2], ok);
	await Promise.all([first, second, last]);
	await mcp.dispose();
});

it("distinguishes pre-abort, in-flight abort and SDK timeout and releases each permit", async () => {
	const started = Promise.withResolvers<void>();
	let calls = 0;
	const { local } = pair((req) => {
		if (req.method === "tools/list") return { tools: [definition("test")] };
		started.resolve();
		return ++calls === 3 ? ok : undefined;
	});
	const mcp = providerFor(local, { callTimeoutMs: 40, maxConcurrency: 1 });
	const [tool] = await mcp.loadTools();
	assert(tool);
	await expect(
		tool.execute({}, { ...ctx, signal: AbortSignal.abort() }),
	).rejects.toMatchObject({ code: "ABORTED" });
	const controller = new AbortController();
	const active = tool.execute({}, { ...ctx, signal: controller.signal });
	await started.promise;
	controller.abort("cancel");
	await expect(active).rejects.toMatchObject({ code: "ABORTED" });
	await expect(tool.execute({}, ctx)).rejects.toMatchObject({
		code: "TIMEOUT",
		cause: expect.any(Error),
	});
	await expect(tool.execute({}, ctx)).resolves.toMatchObject(ok);
	expect(calls).toBe(3);
	await mcp.dispose();
});

it("disposes while calls are running and queued", async () => {
	const started = Promise.withResolvers<void>();
	const { local, closed } = pair((req) => {
		if (req.method === "tools/list") return { tools: [definition("test")] };
		started.resolve();
		return undefined;
	});
	const mcp = providerFor(local, { maxConcurrency: 1 });
	const [tool] = await mcp.loadTools();
	assert(tool);
	const active = expect(tool.execute({}, ctx)).rejects.toMatchObject({
		code: "MCP_ERROR",
	});
	await started.promise;
	const queued = expect(tool.execute({}, ctx)).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
	await mcp.dispose();
	await Promise.all([active, queued]);
	expect(closed).toHaveBeenCalledOnce();
});

it.each([false, true])(
	"preserves image errors and skips registration on late cancellation (abort: %s)",
	async (abort) => {
		const controller = new AbortController();
		const { local } = pair((req) => {
			if (req.method === "tools/list") return { tools: [definition("see")] };
			if (abort) queueMicrotask(() => controller.abort());
			return {
				content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
			};
		});
		const mcp = providerFor(local);
		const [tool] = await mcp.loadTools();
		assert(tool);
		const media = createMediaService();
		const register = vi.spyOn(media, "register");
		await expect(
			tool.execute({}, { ...ctx, media, signal: controller.signal }),
		).rejects.toMatchObject(
			abort
				? { code: "ABORTED" }
				: {
						code: "MEDIA_ERROR",
						message: expect.stringContaining("image header"),
					},
		);
		expect(register).toHaveBeenCalledTimes(abort ? 0 : 1);
		await mcp.dispose();
	},
);

it("maps content blocks in order, registers both image forms and omits binary data without media", async () => {
	const data = Buffer.from("47494638396120001100000000", "hex").toString(
		"base64",
	);
	const mimeType = "image/gif";
	const uri = "file:///sample";
	const { local } = pair((req) => {
		if (req.method === "tools/list") return { tools: [definition("see")] };
		return {
			content: [
				{ type: "text", text: "inline" },
				{ type: "image", data, mimeType },
				{ type: "resource", resource: { uri, text: "embedded" } },
				{ type: "resource", resource: { uri, blob: data, mimeType } },
				{ type: "resource", resource: { uri, blob: data } },
				{ type: "audio", data, mimeType: "audio/mpeg" },
				{ type: "resource_link", uri, name: "sample" },
			],
			isError: true,
			structuredContent: { extra: true },
		};
	});
	const mcp = providerFor(local);
	const [tool] = await mcp.loadTools();
	assert(tool);
	const media = createMediaService();
	const registered = vi.spyOn(media, "register");
	const image = { type: "image", width: 32, height: 17, mimeType };
	await expect(tool.execute({}, { ...ctx, media })).resolves.toMatchObject({
		isError: true,
		content: [
			{ text: "inline" },
			image,
			{ text: "embedded" },
			image,
			{ text: expect.stringContaining("binary") },
			{ text: expect.stringContaining("audio") },
			{ text: expect.stringContaining("sample") },
		],
	});
	expect(registered).toHaveBeenCalledTimes(2);
	const decode = vi.spyOn(Buffer, "from");
	try {
		const result = await tool.execute({}, ctx);
		expect(decode).not.toHaveBeenCalledWith(data, "base64");
		expect(
			result.content.every(
				(part) => part.type === "text" && !part.text.includes(data),
			),
		).toBe(true);
		expect(result.content[1]).toMatchObject({
			text: expect.stringContaining("omitted"),
		});
	} finally {
		decode.mockRestore();
		await mcp.dispose();
	}
});

it("runs MCP tools through Runner and closes the transport once", async () => {
	const { local, closed } = pair((req) =>
		req.method === "tools/list"
			? { tools: [definition("lookup")] }
			: { content: [], structuredContent: { answer: 42 } },
	);
	const mcp = providerFor(local);
	const provider = createMockProvider([
		{ toolCalls: [call("id", "lookup")] },
		{ text: "done" },
	]);
	const runner = createRunner({ provider, env: ctx.env, toolProviders: [mcp] });
	const run = runner.run({ prompt: "go" });
	const events = await drain(run);
	expect(await run.result).toMatchObject({ status: "completed" });
	expect(events.map((e) => e.type)).toContain("tool.completed");
	expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
		role: "tool",
		content: [{ text: '{"answer":42}' }],
	});
	await runner.close();
	await mcp.dispose();
	expect(closed).toHaveBeenCalledOnce();
});

it("times out an SSE connection without an endpoint and retries with a fresh stream", async () => {
	let connections = 0;
	let stream: ReadableStreamDefaultController<Uint8Array>;
	const signals: (AbortSignal | null | undefined)[] = [];
	const encoder = new TextEncoder();
	const mcp = createMcpToolProvider({
		id: "sse",
		connectTimeoutMs: 150,
		transport: {
			type: "sse",
			url: "https://mcp.invalid/sse",
			headers: { "x-test": "yes" },
			async fetch(_, init) {
				expect(new Headers(init?.headers).get("x-test")).toBe("yes");
				if (init?.method !== "POST") {
					connections++;
					signals.push(init?.signal);
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								stream = controller;
								if (connections > 1)
									controller.enqueue(
										encoder.encode("event: endpoint\ndata: /rpc\n\n"),
									);
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				const request: JSONRPCRequest = JSON.parse(String(init.body));
				if ("id" in request) {
					const result =
						request.method === "initialize"
							? initialized(request)
							: { tools: [definition("retried")] };
					const reply = JSON.stringify({
						jsonrpc: "2.0",
						id: request.id,
						result,
					});
					stream.enqueue(encoder.encode(`data: ${reply}\n\n`));
				}
				return new Response(null, { status: 202 });
			},
		},
	});
	await expect(mcp.loadTools()).rejects.toMatchObject({ code: "TIMEOUT" });
	expect(signals[0]?.aborted).toBe(true);
	await expect(mcp.loadTools()).resolves.toMatchObject([{ name: "retried" }]);
	await mcp.dispose();
	expect(signals[1]?.aborted).toBe(true);
});

it("unblocks runner close when startup never settles and emits no preflight events", async () => {
	const started = Promise.withResolvers<void>();
	const close = vi.fn(async () => undefined);
	const mcp = providerFor(
		{
			start: () => {
				started.resolve();
				return new Promise<void>(() => undefined);
			},
			send: vi.fn(),
			close,
		},
		{ connectTimeoutMs: 40 },
	);
	const runner = createRunner({
		toolProviders: [mcp],
		provider: createMockProvider([]),
		env: ctx.env,
	});
	const run = runner.run({ prompt: "go" });
	await started.promise;
	await runner.close();
	await expect(run.result).rejects.toMatchObject({ code: "TIMEOUT" });
	expect(await drain(run)).toEqual([]);
	expect(close).toHaveBeenCalledOnce();
});

it("disposes during asynchronous creation and closes an unowned late transport", async () => {
	const pending = Promise.withResolvers<Transport>();
	const mcp = createMcpToolProvider({
		id: "late",
		transport: { type: "custom", create: () => pending.promise },
	});
	const loading = expect(mcp.loadTools()).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
	await mcp.dispose();
	await loading;
	const close = vi.fn(async () => undefined);
	const start = vi.fn();
	pending.resolve({ start, close, send: vi.fn() });
	await pending.promise;
	expect(close).toHaveBeenCalledOnce();
	expect(start).not.toHaveBeenCalled();
});

it("keeps HTTP error bodies out of public messages and closes without DELETE", async () => {
	const methods: string[] = [];
	const mcp = createMcpToolProvider({
		id: "http",
		needsApproval: true,
		transport: {
			type: "streamable-http",
			url: "https://mcp.invalid/rpc",
			headers: { "x-test": "ok" },
			async fetch(_, init) {
				const method = init?.method ?? "GET";
				methods.push(method);
				expect(new Headers(init?.headers).get("x-test")).toBe("ok");
				if (method !== "POST") return new Response(null, { status: 405 });
				const request: JSONRPCRequest = JSON.parse(String(init?.body));
				if (!("id" in request)) return new Response(null, { status: 202 });
				if (request.method === "tools/call")
					return new Response("sensitive response body", { status: 500 });
				const result =
					request.method === "initialize"
						? initialized(request)
						: { tools: [definition("test")] };
				return Response.json(
					{ jsonrpc: "2.0", id: request.id, result },
					{ headers: { "mcp-session-id": "abc" } },
				);
			},
		},
	});
	const [tool] = await mcp.loadTools();
	assert(tool);
	expect(tool.needsApproval).toBe(true);
	await expect(tool.execute({}, ctx)).rejects.toMatchObject({
		code: "MCP_ERROR",
		message: expect.not.stringContaining("sensitive"),
		cause: expect.objectContaining({
			message: expect.stringContaining("sensitive"),
		}),
	});
	await mcp.dispose();
	expect(methods).not.toContain("DELETE");
});

it("discovers and calls a local stdio server", async () => {
	const server = `
		import {createInterface} from "node:readline";
		for await (const line of createInterface({input:process.stdin})) {
			const {method,id,params} = JSON.parse(line);
			if (id === undefined) continue;
			const result = method === "initialize"
				? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"stdio",version:"1"}}
				: method === "tools/list" ? {tools:[{name:"echo",inputSchema:{type:"object"}}]}
				: {content:[{type:"text",text:params.arguments.text}]};
			console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
		}
	`;
	const mcp = createMcpToolProvider({
		id: "stdio",
		transport: {
			type: "stdio",
			command: process.execPath,
			args: ["--input-type=module", "-e", server],
			stderr: "ignore",
		},
	});
	try {
		const [tool] = await mcp.loadTools();
		assert(tool);
		await expect(tool.execute({ text: "done" }, ctx)).resolves.toMatchObject(
			ok,
		);
	} finally {
		await mcp.dispose();
	}
});
