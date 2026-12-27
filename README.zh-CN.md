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
  <a href="#核心特性">核心特性</a> |
  <a href="#安装">安装</a> |
  <a href="#快速开始">快速开始</a> |
  <a href="#扩展点">扩展点</a> |
  <a href="./README.md">English</a>
</p>

**dagent-ts** 是一个面向 **Node.js `>=22.12.0` 原生 ESM + TypeScript** 的轻量、可扩展 Agent Runtime SDK，以 OpenAI 兼容协议直连 vLLM 等私有部署推理引擎为第一优先场景，唯一运行时依赖为 `zod`。

---

## 核心特性

- **原生 HTTP + SSE 模型适配**：`ChatCompletionsProvider`（`/v1/chat/completions`）与无状态 `ResponsesProvider`（`/v1/responses`），支持 `<think>` / `reasoning_content` 流式推理提取、Prompt Cache 用量统计、首字节前重试与可选 vLLM `/tokenize` 计数。
- **工具并发与工作区安全**：基于 Zod Schema 的 `defineTool`、内置工作区读写/检索/命令工具与路径/命令边界控制；只读工具默认并发执行，写工具串行独占屏障，结果严格保序写回。
- **审批、人机交互与断点恢复**：支持批次前置审批（`ApprovalPolicy`）、内置 UI 交互工具（`ui_confirm` / `ui_text` / `ui_select`，兼容进程内 `UiChannel` 与无头挂起）、`RunCheckpoint` 幂等恢复、串行持久化（`PersistenceSink`）与运行中 `steer()` 插队。
- **Cache-Aware 上下文压缩**：`CacheAwareCompactor` 通过高低水位保护 KV Cache 前缀与工具调用配对，超长工具输出自动落盘并返回预览。
- **按需多模态与生态扩展**：内置轻量图片头解析与内存 LRU（仅在缩放/转码时按需加载 `sharp`），提供开箱即用的 MCP 客户端（`dagent-ts/mcp`）与只读 Skills 扩展（`dagent-ts/skills`）。

## 安装

环境要求：Node.js `>=22.12.0`（原生 ESM）。

```bash
pnpm add dagent-ts

# 按需安装可选 peer 依赖：
# 1) 需要图片缩放 / 转码时
pnpm add sharp
# 2) 需要接入 MCP Server 时
pnpm add @modelcontextprotocol/client
```

包导出入口：

| 入口 | 用途 | 关键导出 |
| --- | --- | --- |
| `dagent-ts` | 核心运行时与内置能力 | `Runner`、`createRunner`、`ReactLoop`、`ChatCompletionsProvider`、`ResponsesProvider`、`LocalEnvironment`、`ToolRegistry`、`defineTool`、`createWorkspaceTools`、`createUiTools`、`CacheAwareCompactor`、`prepareContext`、`InMemoryMediaService`、`parseRunCheckpoint` 等 |
| `dagent-ts/mcp` | MCP 客户端工具扩展 | `McpToolProvider`、`createMcpToolProvider` |
| `dagent-ts/skills` | 只读 Skills 目录与工具 | `FsSkillStore`、`createFsSkillStore`、`createSkillToolProvider`、`SKILL_NAME_PATTERN` |
| `dagent-ts/testing` | 单测与集成测试桩 | `createMockProvider`、`createMemoryEnvironment` |

## 快速开始

### 1. 连接 vLLM / OpenAI 兼容模型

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
	prompt: "列出当前目录的 TypeScript 文件并做简要总结。",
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

### 2. 自定义工具（`defineTool`）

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

### 3. 上下文压缩与 Responses API

```ts
import {
	CacheAwareCompactor,
	ResponsesProvider,
} from "dagent-ts";

const compactor = new CacheAwareCompactor({
	maxContextTokens: 32768,
	highWaterRatio: 0.85,
	lowWaterRatio: 0.6,
	// 可选：接入 LLM 做前缀归档摘要；不传则使用内置轻量摘要
	// summarize: async ({ existingSummary, messages, signal }) => "...",
});

const provider = new ResponsesProvider({
	baseUrl: "http://localhost:8000/v1",
	model: "your-reasoning-model",
	apiKey: "local",
	// 可选：对接 vLLM /tokenize 进行精确上下文计数
	// tokenizeEndpoint: "http://localhost:8000/tokenize",
});
```

将 `compactor` 传入 `createRunner({ provider, env, compactor })` 即可自动生效。

### 4. 无头审批与断点恢复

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

const first = await runner.run({ prompt: "运行 pnpm test" }).result;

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

### 5. MCP 与只读 Skills 扩展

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

## 扩展点

SDK 通过清晰接口预留了常见扩展位，可按需替换而无需修改核心运行时：

| 扩展点 | 抽象接口 | 内置实现 |
| --- | --- | --- |
| 推理循环策略 | `AgentLoop` | `ReactLoop` |
| 执行环境 | `ExecutionEnvironment` | `LocalEnvironment`、`createMemoryEnvironment` |
| 模型协议适配 | `ModelProvider` | `ChatCompletionsProvider`、`ResponsesProvider`、`createMockProvider` |
| 上下文压缩 | `Compactor` | `CacheAwareCompactor` |
| 媒体存储与缩放 | `MediaService` | `InMemoryMediaService` |
| 工具扩展 | `Tool` / `ToolProvider` | `createWorkspaceTools`、`createUiTools`、`McpToolProvider`、`createSkillToolProvider` |
| 技能目录来源 | `SkillStore` | `FsSkillStore` |
| 状态持久化 | `PersistenceSink` | 由宿主按需注入 |
| 审批策略 | `ApprovalPolicy` | 由宿主按需注入 |

## 开发

```bash
pnpm check      # 运行 lint + typecheck + test + build
pnpm lint       # Biome 检查
pnpm typecheck  # TypeScript 6.0 类型检查
pnpm test       # 运行 Vitest 测试
pnpm build      # 输出 ESM 与类型声明至 dist/
```

更完整的模块契约与工程规范见 [PLAN.md](./PLAN.md) 与 [AGENTS.md](./AGENTS.md)。
