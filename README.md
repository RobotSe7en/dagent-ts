<p align="center">
  <img src="https://raw.githubusercontent.com/RobotSe7en/dagent-ts/main/docs/assets/dagent-logo.svg" alt="dagent-ts" width="380">
</p>

<p align="center">
  <strong>Lightweight TypeScript Agent Runtime SDK for OpenAI-compatible &amp; private vLLM deployments.</strong>
</p>

<p align="center">
  <a href="https://github.com/RobotSe7en/dagent-ts/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/RobotSe7en/dagent-ts/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22.12.0-339933">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ESM-3178C6">
</p>

<p align="center">
  <a href="#features">Features</a> |
  <a href="#installation">Installation</a> |
  <a href="#quick-start">Quick Start</a> |
  <a href="#extensibility">Extensibility</a> |
  <a href="./README.zh-CN.md">中文</a>
</p>

**dagent-ts** is a lightweight, extensible Agent Runtime SDK for **Node.js `>=22.12.0` native ESM + TypeScript**, designed first for connecting to private vLLM and OpenAI-compatible inference servers with `zod` as its sole runtime dependency.

---

## Features

- **Native HTTP + SSE Model Providers**: Built-in `ChatCompletionsProvider` (`/v1/chat/completions`) and stateless `ResponsesProvider` (`/v1/responses`), supporting `<think>` / `reasoning_content` extraction, server Prompt Cache accounting, pre-first-byte retries, and optional vLLM `/tokenize` counting.
- **Concurrent Tools & Workspace Safety**: Schema-validated `defineTool` factory, built-in workspace file/search/shell tools with path and command boundary enforcement, concurrent read-only tool execution, exclusive barriers for non-parallel tools, and deterministic result ordering.
- **Approvals, Human-in-the-Loop & Checkpoints**: Pre-batch `ApprovalPolicy`, interactive UI tools (`ui_confirm` / `ui_text` / `ui_select`) supporting both in-process `UiChannel` and headless pause/resume, idempotent `RunCheckpoint` recovery, serial `PersistenceSink`, and live `steer()` injection.
- **Cache-Aware Context Compaction**: `CacheAwareCompactor` uses high/low watermarks to preserve KV Cache prefixes and atomic `assistant <-> tool` turns, while oversized tool outputs spill to artifacts with head/tail previews.
- **On-Demand Multimodal & Ecosystem Extensions**: Pure-TypeScript image header parsing and in-memory LRU (`sharp` loaded dynamically only when resizing/transcoding is required), plus optional `dagent-ts/mcp` client integration and read-only `dagent-ts/skills` support.

## Installation

Requires Node.js `>=22.12.0` (native ESM).

```bash
pnpm add dagent-ts

# Optional peer dependencies (install only when needed):
# 1) For image resizing / transcoding
pnpm add sharp
# 2) For MCP server integration
pnpm add @modelcontextprotocol/client
```

Package entry points:

| Entry | Purpose | Key Exports |
| --- | --- | --- |
| `dagent-ts` | Core runtime & built-ins | `Runner`, `createRunner`, `ReactLoop`, `ChatCompletionsProvider`, `ResponsesProvider`, `LocalEnvironment`, `ToolRegistry`, `defineTool`, `createWorkspaceTools`, `createUiTools`, `CacheAwareCompactor`, `prepareContext`, `InMemoryMediaService`, `parseRunCheckpoint`, etc. |
| `dagent-ts/mcp` | MCP client tool provider | `McpToolProvider`, `createMcpToolProvider` |
| `dagent-ts/skills` | Read-only Skills loader & tools | `FsSkillStore`, `createFsSkillStore`, `createSkillToolProvider`, `SKILL_NAME_PATTERN` |
| `dagent-ts/testing` | Test doubles & helpers | `createMockProvider`, `createMemoryEnvironment` |

## Quick Start

### 1. Connect to vLLM / OpenAI-Compatible Models

```ts
import {
	ChatCompletionsProvider,
	createRunner,
	createWorkspaceTools,
	LocalEnvironment,
} from "dagent-ts";

const provider = new ChatCompletionsProvider({
	baseUrl: "http://localhost:8000/v1",
	model: "your-vllm-model",
	apiKey: "local",
});

const env = new LocalEnvironment(process.cwd());

const runner = createRunner({
	provider,
	env,
	tools: createWorkspaceTools(),
});

const run = runner.run({
	prompt: "List the TypeScript files in this directory and summarize them.",
});

for await (const event of run.events) {
	if (event.type === "model.delta") {
		process.stdout.write(event.delta);
	}
}

const outcome = await run.result;
console.log("\nstatus:", outcome.status);
await runner.close();
```

### 2. Custom Tool (`defineTool`)

```ts
import { defineTool } from "dagent-ts";
import { z } from "zod";

const getWeather = defineTool({
	name: "get_weather",
	description: "Query weather by city name.",
	parallelSafe: true,
	schema: z.object({
		city: z.string().min(1),
	}),
	async execute({ city }) {
		return {
			content: [{ type: "text", text: `${city}: Sunny 24C` }],
		};
	},
});
```

### 3. Context Compaction & Responses API

```ts
import {
	CacheAwareCompactor,
	ResponsesProvider,
} from "dagent-ts";

const compactor = new CacheAwareCompactor({
	maxContextTokens: 32768,
	highWaterRatio: 0.85,
	lowWaterRatio: 0.6,
	// Optional: summarize archived prefixes with an LLM; defaults to built-in lightweight summary
	// summarize: async ({ existingSummary, messages, signal }) => "...",
});

const provider = new ResponsesProvider({
	baseUrl: "http://localhost:8000/v1",
	model: "your-reasoning-model",
	apiKey: "local",
	// Optional: use vLLM /tokenize for exact token counting
	// tokenizeEndpoint: "http://localhost:8000/tokenize",
});
```

Pass `compactor` into `createRunner({ provider, env, compactor })` to enable automatic compaction.

### 4. Headless Approvals & Checkpoint Resume

```ts
import {
	ChatCompletionsProvider,
	createRunner,
	createWorkspaceTools,
	LocalEnvironment,
} from "dagent-ts";

const runner = createRunner({
	provider: new ChatCompletionsProvider({
		baseUrl: "http://localhost:8000/v1",
		model: "your-vllm-model",
		apiKey: "local",
	}),
	env: new LocalEnvironment(process.cwd()),
	tools: createWorkspaceTools(),
	approvalPolicy: {
		evaluate({ tool }) {
			return tool.name === "exec";
		},
	},
});

const first = await runner.run({ prompt: "Run pnpm test" }).result;

if (first.status === "paused") {
	const resumed = await runner.run({
		checkpoint: first.checkpoint,
		resolutions: first.interrupts
			.filter((item) => item.kind === "approval")
			.map((item) => ({
				kind: "approval" as const,
				id: item.approval.id,
				approved: true,
			})),
	}).result;
	console.log("resumed:", resumed.status);
}

await runner.close();
```

### 5. MCP & Read-Only Skills Extensions

```ts
import {
	ChatCompletionsProvider,
	createRunner,
	LocalEnvironment,
} from "dagent-ts";
import { createMcpToolProvider } from "dagent-ts/mcp";
import { createFsSkillStore, createSkillToolProvider } from "dagent-ts/skills";

const mcpProvider = createMcpToolProvider({
	id: "fs-mcp",
	namePrefix: "mcp_",
	transport: {
		type: "stdio",
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-filesystem", process.cwd()],
	},
});

const skillProvider = createSkillToolProvider(
	createFsSkillStore({ roots: ["./skills"] }),
);

const runner = createRunner({
	provider: new ChatCompletionsProvider({
		baseUrl: "http://localhost:8000/v1",
		model: "your-vllm-model",
		apiKey: "local",
	}),
	env: new LocalEnvironment(process.cwd()),
	toolProviders: [mcpProvider, skillProvider],
});
```

## Extensibility

Core extension points are defined via focused interfaces so hosts can swap implementations without modifying the runtime:

| Extension Point | Interface | Built-in Implementation |
| --- | --- | --- |
| Reasoning Loop | `AgentLoop` | `ReactLoop` |
| Execution Environment | `ExecutionEnvironment` | `LocalEnvironment`, `createMemoryEnvironment` |
| Model Protocol | `ModelProvider` | `ChatCompletionsProvider`, `ResponsesProvider`, `createMockProvider` |
| Context Compaction | `Compactor` | `CacheAwareCompactor` |
| Media Storage & Codec | `MediaService` | `InMemoryMediaService` |
| Tools | `Tool` / `ToolProvider` | `createWorkspaceTools`, `createUiTools`, `McpToolProvider`, `createSkillToolProvider` |
| Skill Catalog | `SkillStore` | `FsSkillStore` |
| Persistence | `PersistenceSink` | Host-provided |
| Approval Policy | `ApprovalPolicy` | Host-provided |

## Development

```bash
pnpm check      # Run lint + typecheck + test + build
pnpm lint       # Run Biome checks
pnpm typecheck  # Run TypeScript 6.0 typecheck
pnpm test       # Run Vitest tests
pnpm build      # Build ESM & declarations to dist/
```

See [PLAN.md](./PLAN.md) and [AGENTS.md](./AGENTS.md) for detailed module contracts and engineering conventions.
