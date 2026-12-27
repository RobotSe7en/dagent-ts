# dagent-ts

面向 **Node.js `>=22.12.0` 原生 ESM + TypeScript** 的轻量、高内聚、可扩展 Agent Runtime SDK，默认以 **OpenAI 兼容协议直连 vLLM 等私有部署推理引擎** 为第一优先场景。核心运行时唯一生产依赖为 `zod@^4.2.0`。

## 核心特性

- **原生 `fetch` + 零依赖 SSE**：提供 `ChatCompletionsProvider`（`/v1/chat/completions`）与无状态 `ResponsesProvider`（`/v1/responses`），支持 `<think>` / `reasoning_content` / `reasoning` 流式提取、Server Prompt Cache 用量统计、首字节前指数退避重试及可选 vLLM `/tokenize` 计数。
- **工具并发与执行边界**：基于 Zod v4 Schema 的 `defineTool` 工厂、`LocalEnvironment` 安全本地环境（`lstat` / `realpath` 防悬空软链与逃逸、命令拦截、敏感环境变量脱敏、POSIX 进程组超时与取消清理）；批内 `parallelSafe: true` 工具默认并发执行（上限 `8`），非安全工具构筑独占屏障，结果严格保序写回。
- **审批、交互与断点恢复**：支持批次前置 `ApprovalPolicy`、内置 `createUiTools()`（`ui_confirm` / `ui_text` / `ui_select`，双向兼容进程内 `UiChannel` 与无头 `run.paused` 中断）、`RunCheckpoint` + `pendingBatch` 幂等恢复、串行 `PersistenceSink` 与运行中 `steer()` 插队。
- **Cache-Aware 上下文管理**：`CacheAwareCompactor` 采用高低水位滞回策略保护 KV Cache 前缀与 `assistant <-> tool` 原子配对，优先截短旧工具回显再按完整轮次归档摘要；超长工具结果可通过 `storeArtifact` 溢出落盘并返回预览。
- **按需轻量多模态**：内置纯 TypeScript PNG / JPEG / WEBP / GIF 魔数与宽高解析，配合 `InMemoryMediaService`（SHA-256 内容寻址 LRU 与 Checkpoint 媒体导入导出）；仅在需要缩放或转码时按需动态加载可选对等依赖 `sharp`。
- **独立可选子路径与静态架构守卫**：`dagent-ts/mcp`（`@modelcontextprotocol/client`）、`dagent-ts/skills`（只读 `SKILL.md` 目录扫描与资源读取）、`dagent-ts/testing`；模块边界与零环依赖由 [tests/architecture.test.ts](./tests/architecture.test.ts) 通过 TypeScript AST 自动校验。

## 安装与导出入口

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

## 核心扩展点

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

## 开发与校验

```bash
pnpm check      # 运行 lint + typecheck + test + build
pnpm lint       # Biome 检查
pnpm typecheck  # TypeScript 6.0 类型检查
pnpm test       # Vitest 单元测试与 AST 架构守卫测试
pnpm build      # 输出 ESM 与类型声明至 dist/
```

更完整的模块契约与工程规范见 [PLAN.md](./PLAN.md) 与 [AGENTS.md](./AGENTS.md)。
