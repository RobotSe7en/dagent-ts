# `dagent-ts` 架构设计与全量实施计划（PLAN.md）

> **定位声明**：本文档是 `dagent-ts` 的唯一架构规范与 Codex 实施蓝图。`../dagent`（Python SDK）仅作功能边界参考，**严禁迁移其历史架构、兼容层或防御性冗余代码**。所有工程红线见 [AGENTS.md](./AGENTS.md)。

---

## 1. 项目定位、设计原则与范围边界

### 1.1 目标定位

构建一个面向 **Node.js `>=22.12.0` 原生 ESM + TypeScript `^6.0.3`** 的轻量、高内聚、低耦合、可扩展 Agent Runtime SDK，默认以 **OpenAI 兼容协议直连 vLLM 等私有部署推理引擎** 为第一优先场景，兼顾清晰的类型契约、确定性资源生命周期与自动化架构约束。

### 1.2 全部采用最新能力（零历史包袱）

- **并发执行默认开启**：批内标记 `parallelSafe: true` 的只读工具默认并发执行（默认并发上限 `8`），非安全工具（写文件、执行命令等）串行执行且构筑独占屏障，结果严格按模型原始 `tool_calls` 顺序写回上下文。
- **服务端 Prompt Cache 用量默认采集**：统一解析 `prompt_tokens_details.cached_tokens` / `cache_creation_input_tokens` / `cache_read_input_tokens`，并在每次模型调用后按增量统计暴露给运行时与压缩器。
- **单一 `tool.name` 命名体系**：全库统一使用合法工具标识符 `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`，彻底移除 `capability.id` 映射、别名转换与旧格式迁移。
- **无状态 `Runner`**：`Runner` 不在内存中缓存已完成的 `runId -> result`；外部调用方通过 `RunCheckpoint`（`schemaVersion: 1`）显式恢复或通过 `PersistenceSink` 持久化事件与增量批次。
- **唯一压缩器实现 `CacheAwareCompactor`**：高低水位（`highWaterRatio` / `lowWaterRatio`）控制上下文窗口，严格保护安全前沿前缀与 `assistant(toolCalls) <-> tool` 配对原子性，保证 KV Cache 前缀命中率。
- **直连串行持久化 `PersistenceSink.commit`**：移除中间 `AckChannel` 排队抽象，由运行时直接串行 awaited 提交 `ChangeBatch`（支持 `AbortSignal`）。
- **精简内置 Prompt 策略**：默认由调用方传入 `systemPrompt`，SDK 仅提供极简 `DEFAULT_SYSTEM_PROMPT`（约 10 行通用指令）与可控 `assembleSystemPrompt` 拼接函数。
- **纯原生 HTTP + SSE Provider**：零 `openai` 官方 SDK 依赖，直接基于标准 `fetch` 与自定义零依赖 SSE 状态机对接 vLLM `/v1/chat/completions` 与 `/v1/responses`，支持 `extraBody` 透传、`<think>`/`reasoning`/`reasoning_content` 提取与可选 `/tokenize` 计数。
- **按需轻量媒体管线**：纯 TypeScript 魔数识别与 PNG/JPEG/WEBP/GIF 头部宽高解析，仅在需要缩放或重编码时通过动态 `import('sharp')` 加载可选对等依赖，内存内容寻址 LRU 存储图片，仅在跨进程 checkpoint 场景按字节上限导出/导入二进制块。
- **MCP & Skills 独立可选入口**：`dagent-ts/mcp` 基于 `@modelcontextprotocol/client@^2.5.0`；`dagent-ts/skills` 提供纯只读 `SkillStore` + `FsSkillStore` + `skill_list` / `skill_view` 工具。

### 1.3 明确不做清单（YAGNI）

1. DAG 编排器与工作流引擎（`dag`）。
2. Python 版 JSON / Checkpoint / Conversation 多版本 Schema 迁移与兼容层。
3. `/openapi.json` 自动猜测模型能力列表与静态硬件猜测表。
4. `Subagent` 完整实现、`Validator` 完整实现、`Sandbox`（Docker / E2B 等）具体实现（仅通过干净接口预留替换位）。
5. 技能沉淀（`SkillDistiller`）、`skill_save`、`skill-creator`、ZIP/tarball 技能包安装。
6. `ProfileStore`、`.md` 系统模板打包器、`RunTrace` 独立追踪子系统。
7. `legacy` / `chunked` 等历史上下文压缩策略。
8. `AckChannel`、`Memory` 遗留工具、`OnlyOffice` 等宿主耦合配置。
9. Node `AsyncLocalStorage` / 21 个隐式 `ContextVar`、`node:async_hooks`、`process.getBuiltinModule`、`module.createRequire`。

### 1.4 预留可扩展点

| 扩展点 | 抽象接口 | 默认实现 | 未来可插拔方向 |
| --- | --- | --- | --- |
| 推理循环策略 | `AgentLoop` | `ReactLoop` | Reflexion / Plan-Execute / Tree-Search |
| 执行环境 | `ExecutionEnvironment` | `LocalEnvironment` / `MemoryEnvironment` | Docker / Firecracker / Remote Sandbox |
| 模型协议适配 | `ModelProvider` | `ChatCompletionsProvider` / `ResponsesProvider` | Anthropic / Gemini / 本地推理 IPC |
| 上下文压缩 | `Compactor` | `CacheAwareCompactor` | 摘要模型压缩 / 分层检索压缩 |
| 媒体存储与缩放 | `MediaService` | `InMemoryMediaService` | 对象存储 / 远端缩略图服务 |
| 工具扩展 | `Tool` / `ToolProvider` | Workspace Builtins / UI Tools / MCP / Skills | SubagentTool / Custom Domain Tools |
| 技能目录来源 | `SkillStore` | `FsSkillStore` | 数据库 / Git / Registry 技能源 |
| 状态持久化 | `PersistenceSink` | 无（可选注入） | PostgreSQL / SQLite / Redis 持久化 |
| 审批策略 | `ApprovalPolicy` | 无（按需注入） | RBAC / 风险评分 / 自动放行规则 |

---

## 2. 工程配置、工具链与 CI 门禁

### 2.1 `package.json` 精确规格

- `"name": "dagent-ts"`，`"version": "0.1.0"`，`"type": "module"`，`"engines": { "node": ">=22.12.0" }`。
- `"sideEffects": false`。
- `"exports"`（M1–M3 包含 `.` 与 `./testing`；M4 增加 `./mcp` 与 `./skills`）：
  - `"."`: `{ "types": "./dist/index.d.ts", "import": "./dist/index.js" }`
  - `"./testing"`: `{ "types": "./dist/testing/index.d.ts", "import": "./dist/testing/index.js" }`
  - `"./mcp"`: `{ "types": "./dist/mcp/index.d.ts", "import": "./dist/mcp/index.js" }` (M4)
  - `"./skills"`: `{ "types": "./dist/skills/index.d.ts", "import": "./dist/skills/index.js" }` (M4)
- `"dependencies"`: `{ "zod": "^4.2.0" }`（**唯一生产依赖**）。
- `"peerDependencies"`: `{ "@modelcontextprotocol/client": "^2.5.0", "sharp": "^0.35.0" }`（**在 `peerDependenciesMeta` 中均标为 `"optional": true`，严禁写入 `optionalDependencies` 或 `dependencies`**）。
- `"devDependencies"`:
  - `"@biomejs/biome": "^2.6.11"`
  - `"@types/node": "^24.0.0"`
  - `"typescript": "^6.0.3"`
  - `"vitest": "^5.1.2"`
- `"scripts"`:
  - `"lint": "biome check ."`
  - `"format": "biome check --write ."`
  - `"typecheck": "tsc --noEmit"`
  - `"build": "tsc -p tsconfig.build.json"`
  - `"test": "vitest run"`
  - `"check": "pnpm lint && pnpm typecheck && pnpm test && pnpm build"`

### 2.2 TypeScript `^6.0.3` 双配置

**`tsconfig.json`**（覆盖 `src/**/*` 与 `tests/**/*`，`noEmit: true`）：

```json
{
  "compilerOptions": {
    "target": "es2024",
    "lib": ["ES2024"],
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "types": ["node"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

**`tsconfig.build.json`**（仅编译 `src/**/*.ts` 到 `dist/`）：

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist",
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "noEmit": false
  },
  "include": ["src/**/*.ts"]
}
```

### 2.3 Biome `^2.6.11` 配置（已验证 Schema）

- 必须使用 `files.includes: ["**", "!dist", "!node_modules", "!coverage"]`。
- 必须使用 `linter.domains: { "project": "recommended", "types": "recommended" }` 与 `rules.preset: "recommended"`（禁用已废弃的 `recommended: true`）。
- 必须启用规则：
  - `nursery.noFloatingPromises`: `"error"`
  - `correctness.noUnusedVariables`: `{ "level": "error", "options": { "ignoreUsingDeclarations": true } }`
  - `style.useImportType`: `"error"`
  - `suspicious.noExplicitAny`: `"error"`
  - `suspicious.noEmptyBlockStatements`: `"error"`
- 注意：Biome 2.6 同时格式化 `.github/workflows/ci.yml`（YAML 数组默认使用双引号如 `node-version: ["22", "24"]`）。

### 2.4 GitHub Actions CI（`.github/workflows/ci.yml`）

- 触发条件：`push` 到 `main` 与所有 `pull_request`。
- 运行环境：`ubuntu-latest`，策略矩阵 `node-version: ["22", "24"]`。
- 步骤：`actions/checkout@v4` -> `pnpm/action-setup@v4` (version `10`) -> `actions/setup-node@v4` (开启 pnpm cache) -> `pnpm install --frozen-lockfile` -> `pnpm check` -> **构建产物冒烟验证**：
  ```bash
  node --input-type=module -e "import * as d from './dist/index.js'; import * as t from './dist/testing/index.js'; console.log(Object.keys(d).length, Object.keys(t).length);"
  ```
  （M4 后在冒烟脚本中补齐对 `./dist/mcp/index.js` 与 `./dist/skills/index.js` 的导入检查）。

### 2.5 AST 架构守卫（`tests/architecture.test.ts`）

利用 TypeScript `6.0.3` 编译器 API（`ts.createSourceFile`）静态解析 `src/` 与 `tests/` 所有 `.ts` 文件，必须强制校验以下全部规则：

1. **跨模块 Barrel 导入约束**：从另一模块目录导入只能指向 `../<mod>/index.js`（或 M4 后同级 `./index.js` 规则以外的模块出口）；禁止跨模块深路径导入（如 `../environment/local.js`、`../environment/boundary.js`）。
2. **模块依赖矩阵白名单**：严格校验 AGENTS.md 中的矩阵（含 `src/index.ts` 与 `testing` 的额外限制）。
3. **仅 `import type` 约束**：`context/` 引用 `provider/` 时，检查每个 `ImportDeclaration` / `ExportDeclaration` 必须满足 `isTypeOnly` 或所有具名导入均带 `type` 修饰，禁止运行时值导入或副作用导入；禁止其他模块对 `provider/` 以外违例的同级值依赖。
4. **基础设施隔离约束**：
   - 使用 `node:module` 的 `isBuiltin()` 识别所有 `node:*` 与无前缀内置模块（如 `'fs'`、`'child_process'`）。
   - `protocol/` 零内置模块导入，且 AST 中禁止出现 `Buffer` 标识符引用。
   - 仅 `environment/` 允许 `node:child_process`（及 `child_process`）。
   - 仅 `environment/` 与（M4 的只读）`skills/` 允许 `node:fs` / `node:fs/promises`。
   - 禁止在任何 `src/` 文件中使用 `node:async_hooks`、`process.getBuiltinModule`、`module.createRequire`。
   - 禁止包自引用（`dagent-ts` 或 `dagent-ts/*` 出现在 `src/` 导入中）。
5. **可选依赖物理隔离**：
   - `sharp` 只能在 `media/` 中出现，且只能通过动态 `import('sharp')` 导入，禁止顶层静态 `import`（`import type` 除外）。
   - `@modelcontextprotocol/*` 只能在 `mcp/` 中出现。
6. **`src/index.ts` 边界防护**：不得导入或再导出 `mcp/`、`skills/`、`testing/`，也不得泄露 `resolveWorkspacePath`、`canonicalizeSafePath`、`assertCommandAllowed`、`sanitizeEnv`、`assertValidToolName` 等内部安全辅助函数。
7. **禁止文件/目录反模式**：不允许存在 `src/types/` 目录；任何 `.ts` 文件内禁止 `namespace`、`enum` 声明与 `any` 类型注解。
8. **图论零环检测**：构建文件级有向图与模块级有向图，使用 DFS 三色标记验证 zero cycles。
9. **`package.json` 导出一致性**：遍历 `exports`，验证每个 `import` 与 `types` 路径对应的源文件入口存在于 `src/` 且映射一致。

---

## 3. 模块设计与核心接口契约

### 3.1 `src/protocol/` — 纯协议、类型与边界 Schema

文件规划：`errors.ts`, `types.ts`, `schemas.ts`, `index.ts`

1. **`errors.ts`**：
   - `DagentErrorCode` 联合字面量类型：
     - `'INVALID_ARGUMENT'` | `'INVALID_STATE'` | `'BOUNDARY_VIOLATION'` | `'PERMISSION_DENIED'` | `'TOOL_NOT_FOUND'` | `'TOOL_EXECUTION'` | `'PROVIDER_HTTP'` | `'PROVIDER_STREAM'` | `'PROVIDER_RATE_LIMIT'` | `'MEDIA_ERROR'` | `'MCP_ERROR'` | `'SKILL_ERROR'` | `'PERSISTENCE_ERROR'` | `'TIMEOUT'` | `'ABORTED'`
   - `class DagentError extends Error`：
     - `readonly code: DagentErrorCode`
     - `readonly retryable: boolean`
     - `readonly details?: Readonly<Record<string, unknown>>`
     - 构造器仅在 `options?.cause !== undefined` 时传给 `super(message, { cause: options.cause })`，避免写入自有 `cause: undefined` 属性污染校验或序列化。
   - `isDagentError(err: unknown): err is DagentError`（结构+品牌安全判定，不依赖跨 realm fragile `instanceof` 单判）及 `toDagentError(err: unknown, fallbackCode?: DagentErrorCode): DagentError`。
   - `aggregateErrors(errors: readonly unknown[], message: string, fallbackCode?: DagentErrorCode): Error`（辅助规则：空数组不抛；单个 error 直接返回或转 `Error`；多个 error 返回 ES2021 `new AggregateError(errors, message)` —— **严禁使用 `SuppressedError`**）。

2. **`types.ts`**：手写零运行时开销的 `readonly` 接口与可辨识联合：
   - **消息与内容块**：
     - `TextPart`: `{ readonly type: 'text'; readonly text: string }`
     - `ImagePart`: `{ readonly type: 'image'; readonly mediaId: string; readonly mimeType: string; readonly width?: number; readonly height?: number; readonly byteSize?: number; readonly sha256?: string }`
     - `ToolCall`: `{ readonly id: string; readonly name: string; readonly argumentsJson: string }`
     - `ReasoningBlock`: `{ readonly type: 'reasoning'; readonly text: string; readonly encrypted?: boolean }`（支持私有部署模型/Responses API 思考文本及不透明摘要回放）
     - `Message` 可辨识联合：
       - `UserMessage`: `{ readonly role: 'user'; readonly content: readonly (TextPart | ImagePart)[] }`
       - `AssistantMessage`: `{ readonly role: 'assistant'; readonly content: readonly (TextPart | ReasoningBlock)[]; readonly toolCalls?: readonly ToolCall[] }`
       - `ToolResultMessage`: `{ readonly role: 'tool'; readonly toolCallId: string; readonly toolName: string; readonly content: readonly (TextPart | ImagePart)[]; readonly isError?: boolean }`
   - **会话与媒体**：
     - `ConversationState`: `{ readonly messages: readonly Message[]; readonly summary?: string }`
     - `MediaBlob`: `{ readonly mediaId: string; readonly mimeType: string; readonly dataBase64: string; readonly width?: number; readonly height?: number }`
     - `MediaService`:
       - `register(data: Uint8Array, mimeType?: string): Promise<ImagePart>`
       - `getBytes(mediaId: string): Promise<{ readonly data: Uint8Array; readonly mimeType: string } | undefined>`
       - `toDataUrl(mediaId: string): Promise<string>`
       - `has(mediaId: string): boolean`
       - `exportBlobs?(mediaIds: readonly string[], maxTotalBytes?: number): Promise<readonly MediaBlob[]>`
       - `importBlobs?(blobs: readonly MediaBlob[]): Promise<void>`
       - `clear?(): void`
   - **游标、用量与审批**：
     - `ResultCursor`: `{ readonly offset: number; readonly limit: number }`（均需正整数 `>= 1` 对 `limit`，`>= 0` 对 `offset`；注意空文件/零返回时不生成 `limit: 0`）。
     - `TokenUsage`: `{ readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly cachedInputTokens?: number; readonly cacheCreationInputTokens?: number; readonly reasoningTokens?: number }`
     - `ApprovalRequest`: `{ readonly id: string; readonly toolCallId: string; readonly toolName: string; readonly argumentsJson: string; readonly reason?: string }`
   - **UI 交互与无头中断（M2）**：
     - `UiPrompt`:
       - `confirm`: `{ readonly id: string; readonly kind: 'confirm'; readonly title: string; readonly message: string; readonly defaultValue?: boolean }`
       - `text`: `{ readonly id: string; readonly kind: 'text'; readonly title: string; readonly message: string; readonly defaultValue?: string; readonly placeholder?: string }`
       - `select`: `{ readonly id: string; readonly kind: 'select'; readonly title: string; readonly message: string; readonly options: readonly { readonly value: string; readonly label: string; readonly description?: string }[]; readonly multiple?: boolean }`
     - `UiAnswer`: 对应 `kind` 的响应结果（含 `cancelled?: boolean`）。
     - `InterruptRequest`: 批准请求 (`kind: 'approval'`, 含 `approval: ApprovalRequest`) 或 UI 提问 (`kind: 'ui'`, 含 `toolCallId`, `toolName`, `prompt: UiPrompt`)。
     - `InterruptResolution`: 恢复决策（`kind: 'approval'` -> `approved: boolean`, `reason?`; 或 `kind: 'ui'` -> `answer: UiAnswer`）。
   - **断点与变更批次（M1 定型核心结构，M2 驱动持久化与恢复）**：
     - `PendingBatchState`: `{ readonly turn: number; readonly assistantMessage: AssistantMessage; readonly completedResults: readonly ToolResultMessage[]; readonly pendingInterrupts: readonly InterruptRequest[] }`
     - `RunCheckpoint`: `{ readonly schemaVersion: 1; readonly runId: string; readonly turn: number; readonly conversation: ConversationState; readonly usage: TokenUsage; readonly pendingBatch?: PendingBatchState; readonly mediaBlobs?: readonly MediaBlob[] }`
     - `ChangeBatch`: `{ readonly runId: string; readonly turn: number; readonly appendedMessages: readonly Message[]; readonly compactedMessageCount?: number; readonly summary?: string; readonly usageDelta?: TokenUsage; readonly checkpoint?: RunCheckpoint }`
   - **事件与结果**：
     - `RunEvent` 联合：`run.started` | `turn.started` | `model.delta` | `model.reasoning_delta` | `turn.completed` | `tool.started` | `tool.completed` | `context.compacted` | `steering.drained` | `interrupt.requested` | `run.completed` | `run.paused` | `run.aborted` | `run.failed`
     - `RunOutcome` 联合：
       - `{ readonly status: 'completed'; readonly runId: string; readonly text: string; readonly conversation: ConversationState; readonly usage: TokenUsage; readonly turns: number }`
       - `{ readonly status: 'paused'; readonly runId: string; readonly interrupts: readonly InterruptRequest[]; readonly checkpoint: RunCheckpoint }`
       - `{ readonly status: 'aborted'; readonly runId: string; readonly conversation: ConversationState; readonly usage: TokenUsage; readonly turns: number; readonly reason?: string }`
       - `{ readonly status: 'failed'; readonly runId: string; readonly error: DagentError; readonly conversation?: ConversationState; readonly usage: TokenUsage; readonly turns: number }`

3. **`schemas.ts`**：
   - 使用 `zod@^4.2.0` 验证不可信外部输入（反序列化 JSON checkpoint、外部传入 `ConversationState`、恢复请求 `InterruptResolution`）。
   - 必须包含交叉不变量校验（`.superRefine`）：
     - `schemaVersion === 1`
     - `MediaBlob.dataBase64` 必须为合法 base64 格式且带长度上限保护；
     - `PendingBatchState` 中每条 `completedResults[i].toolCallId` 必须存在于 `assistantMessage.toolCalls`，不能重复，且与 `pendingInterrupts` 的 `toolCallId` 无越界/冲突；
     - `ToolResultMessage` 中 `cursor`（如有）`offset >= 0`, `limit >= 1`。

---

### 3.2 `src/environment/` — 执行环境抽象与安全本地实现

文件规划：`types.ts`, `boundary.ts`, `local.ts`, `index.ts`

1. **`types.ts`**：
   - `DEFAULT_READ_LIMIT = 200`（行数）及合理字节上限常量（如 `DEFAULT_MAX_READ_BYTES = 256 * 1024`、`DEFAULT_EXEC_TIMEOUT_MS = 30_000`、`DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024`）。
   - `ExecutionEnvironment` 接口：
     - `readonly workspaceRoot: string`
     - `readFile(path: string, options?: { offset?: number; limit?: number; signal?: AbortSignal }): Promise<{ readonly content: string; readonly totalLines: number; readonly truncated: boolean; readonly nextOffset?: number }>`
     - `readFileBytes(path: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<{ readonly data: Uint8Array; readonly byteLength: number }>`
     - `writeFile(path: string, content: string, options?: { signal?: AbortSignal }): Promise<{ readonly path: string; readonly bytesWritten: number }>`
     - `glob(pattern: string, options?: { cwd?: string; maxResults?: number; signal?: AbortSignal }): Promise<{ readonly paths: readonly string[]; readonly truncated: boolean }>`
     - `grep(query: string, options?: { path?: string; glob?: string; isRegex?: boolean; caseSensitive?: boolean; maxResults?: number; signal?: AbortSignal }): Promise<{ readonly matches: readonly GrepMatch[]; readonly truncated: boolean }>`
     - `exec(command: string, options?: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: Readonly<Record<string, string>>; signal?: AbortSignal }): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly truncated: boolean }>`
     - `storeArtifact(name: string, content: string, options?: { signal?: AbortSignal }): Promise<string>`（供上下文溢出落盘返回相对路径）
     - `dispose?(): Promise<void>`

2. **`boundary.ts`**（严格私有于 `environment/`，绝不从 `index.ts` 导出）：
   - `canonicalizeSafePath(rootReal: string, targetInput: string, options: { allowMissing: boolean })`：
     - **核心安全规范**：分离 `lstat` 与 `realpath`！
       - 目标存在时（`lstat` 成功）直接 `realpath` 并校验 `isPathInside(rootReal, resolved)`；若 `realpath` 在 `lstat` 成功后抛错（说明是悬空 symlink 或损坏节点），**必须直接拒绝并抛出 `BOUNDARY_VIOLATION`**，严禁回退父目录。
       - 仅当 `lstat` 明确返回 `ENOENT` 且 `allowMissing: true`（如写新文件）时，沿未创建的路径段向上寻找最近存在的祖先目录做 `realpath`，校验其处于 `rootReal` 内后再拼接剩余段。
   - `isPathInside(rootReal: string, candidateReal: string): boolean`：使用 `path.relative(rootReal, candidateReal)`，检查 `rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))`。
   - `assertCommandAllowed(command: string, blockedPatterns?: readonly RegExp[])`：阻断空命令、常见高危破坏模式（如根目录删除、fork炸弹、写块设备、越权环境变量注入尝试等）并允许用户附加自定义阻断正则。
   - `sanitizeEnv(baseEnv: NodeJS.ProcessEnv, overrides?: Readonly<Record<string, string>>)`：剔除敏感变量（`/key|secret|token|password|credential|auth|cookie/i`）并保留基础可执行环境，确保绝不在异常或输出中回显密钥。

3. **`local.ts`**：
   - `class LocalEnvironment implements ExecutionEnvironment`：
     - 构造时同步或懒解析 `realpath(workspaceRoot)`（注意若传入根路径本身不存在应明确报 `BOUNDARY_VIOLATION` / `INVALID_ARGUMENT`）。
     - `readFile`: 检查 `stat.isFile()`（拒绝目录/FIFO/设备）、限制单次读最大字节防 OOM、正确处理空文件（`totalLines: 0, truncated: false`）与 1-based 或 0-based 明确约定的行切片（推荐统一 1-based `offset >= 1` 并在 JSDoc 与 tool description 明确说明）。
     - `readFileBytes`: 同样 `stat.isFile()` + 大小检查，超过 `maxBytes` 显式报错而非静默截断损坏二进制图片。
     - `writeFile`: `canonicalizeSafePath(..., { allowMissing: true })` 创建父目录前逐级拒绝越界 symlink，原子写或直接写并校验字节数。
     - `glob`: 基于 Node 原生 `fs.promises.glob`（`exclude` 接收相对路径字符串数组），先探测 `maxResults + 1` 条再判断是否真正 `truncated`，**绝不触发 off-by-one 误报**；对每条命中执行 `realpath` 边界过滤（跳过越界软链）。
     - `grep`: 使用有界文件扫描 + 行匹配（支持正则与字面量、默认大小写敏感可配置），同样用 `maxResults + 1` 精确判定 `truncated`，跳过二进制文件或超大单文件并记录过滤边界。
     - `exec`:
       - 在 POSIX 上以 `detached: true` 启动子进程（`spawn(shell, ['-c', command], ...)`）。
       - 使用 `node:string_decoder` (`StringDecoder('utf8')`) 逐块解码 `stdout`/`stderr`，维护独立字节预算与总预算，超过预算安全截断并在末尾加 `[truncated]` 提示，绝不劈裂多字节 UTF-8 字符。
       - 超时或 `AbortSignal` 触发时，通过幂等 kill 辅助向 `-pid`（整个进程组）发送 `SIGTERM`，宽限期后（如 `500ms`）仍未退出则发 `SIGKILL`，严格校验 `Number.isFinite(timeoutMs)` 并钳位于安全上下限内，确保移除所有 listener 与 timer 防止事件循环泄漏。
     - `storeArtifact`: 写入 `.dagent-artifacts/<sanitized-name>`，走与 `writeFile` 相同的路径逃逸检查，返回相对路径。

---

### 3.3 `src/provider/` — 原生 HTTP + SSE 模型适配层

文件规划：`types.ts`, `sse.ts`, `reasoning.ts`, `chat-completions.ts`, `responses.ts` (M3), `index.ts`

1. **`types.ts`**：
   - `ModelRequest`:
     - `readonly systemPrompt?: string`
     - `readonly messages: readonly Message[]`
     - `readonly summary?: string`
     - `readonly tools?: readonly ToolDefinition[]`
     - `readonly media?: MediaService`
     - `readonly maxOutputTokens?: number`
     - `readonly temperature?: number`
     - `readonly extraBody?: Readonly<Record<string, unknown>>`
     - `readonly signal?: AbortSignal`
   - `ToolDefinition`: `{ readonly name: string; readonly description: string; readonly parameters: Readonly<Record<string, unknown>> }`
   - `ModelStreamEvent`:
     - `{ readonly type: 'text_delta'; readonly delta: string }`
     - `{ readonly type: 'reasoning_delta'; readonly delta: string }`
     - `{ readonly type: 'tool_call_delta'; readonly index: number; readonly id?: string; readonly name?: string; readonly argumentsDelta?: string }`
     - `{ readonly type: 'usage'; readonly usage: TokenUsage }`
     - `{ readonly type: 'done'; readonly finishReason: string }`
   - `ModelResponse`:
     - `{ readonly content: readonly (TextPart | ReasoningBlock)[]; readonly toolCalls: readonly ToolCall[]; readonly usage: TokenUsage; readonly finishReason: string }`
   - `ModelProvider`:
     - `readonly name: string`
     - `stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>`
     - `complete(request: ModelRequest): Promise<ModelResponse>`
     - `countTokens?(request: ModelRequest): Promise<number>`（可选，用于精确预算及 vLLM `/tokenize`）

2. **`sse.ts`**：
   - 零依赖 Web `ReadableStream<Uint8Array>` SSE 解析器：处理 `\r\n` / `\n` / `\r`、分片跨越 UTF-8 字符边界、多行 `data:` 拼接、`[DONE]` 终止符与非 2xx HTTP 状态码结构化错误映射（429 / 5xx 标记 `retryable: true`，401/403/400 标记 `retryable: false`，绝不在错误消息与 `details` 中包含 `apiKey` 或 `Authorization` 头）。
   - 流取消时主动释放 `reader.cancel()` 并清理超时计时器。

3. **`reasoning.ts`**：
   - 统一流式思考解析器（状态机）：
     - 支持字段级别：`delta.reasoning_content`、`delta.reasoning`；
     - 支持内联 `<think>...</think>` 标签（含跨 chunk 拆分标签边界如 `<thi` + `nk>` 的精确前缀缓冲，确保正文与思考流严格隔离，不丢字不串台）；
     - 支持历史消息序列化时选择是否回放思考块（`replayReasoning: boolean`）。

4. **`chat-completions.ts`（M1 核心）**：
   - `ChatCompletionsProvider` 配置：`baseUrl`, `apiKey?`, `model`, `headers?`, `timeoutMs?`, `maxRetries?`, `extraBody?`, `includeUsage?`（默认 `true` 发送 `stream_options: { include_usage: true }`，支持单次请求覆盖）、`tokenizeEndpoint?`（M3 支持 vLLM `/tokenize`）、`fetch?`（可注入以便单测与自定义传输）。
   - 首字节前指数退避重试（仅对网络抖动/429/502/503/504 且未发出任何有效 delta 前重试，`Retry-After` 支持，严格受 `AbortSignal` 控制；一旦收到首个语义事件则绝不静默重试以防重复输出）。
   - 解析 `media` 服务引用，将历史 `ImagePart` 按 `await media.toDataUrl(part.mediaId)` 编码为 OpenAI `image_url`（若图片缺失则显式抛出 `MEDIA_ERROR`）。
   - `complete()` 默认可直接收集 `stream()` 并组装完整 `ModelResponse`，或走非流式快捷路径，两路径对 `ToolCall` 参数 JSON、`ReasoningBlock` 与 `TokenUsage` 保持语义完全一致。

5. **`responses.ts`（M3）**：
   - 平级无状态 `ResponsesProvider`，对接 OpenAI `/v1/responses` 接口（适配新推理模型与 `reasoning.summary` / encrypted reasoning），复用 `sse.ts` 与 `ModelProvider` 统一抽象。

---

### 3.4 `src/media/` — 轻量图片Codec与内存LRU（M3核心交付，M1先空出接口位）

文件规划：`codec.ts`, `store.ts`, `index.ts`

1. **`codec.ts`**：
   - `ImagePolicy`: `{ readonly maxInputBytes: number; readonly maxDimension: number; readonly maxImagesPerMessage?: number; readonly targetMimeType?: 'image/png' | 'image/jpeg' | 'image/webp' }`
   - 纯 TypeScript 魔数识别与容器头部解析（PNG IHDR、JPEG SOF0/SOF2、WEBP VP8/VP8L/VP8X、GIF LSD），无需安装原生依赖即可快速识别 MIME 与宽高。
   - **按需动态 `import('sharp')`**：仅当像素尺寸超过 `maxDimension`、字节超限或格式需转码时才异步尝试加载 `sharp`；若环境中未安装可选依赖 `sharp` 且图片未超原始限制则无损直通，若必须缩放且缺 `sharp` 则抛出清晰的 `MEDIA_ERROR` 引导安装 `sharp`。
2. **`store.ts`**：
   - `InMemoryMediaService implements MediaService`：
     - SHA-256 内容寻址生成确定性 `mediaId`，LRU 淘汰按总字节容量 `maxTotalBytes` 与条目上限控制。
     - `exportBlobs(mediaIds, maxCheckpointMediaBytes)`: 导出当前会话用到的图片，超过总字节配额时抛出明确 `MEDIA_ERROR` 或执行配置策略，防止 checkpoint JSON 无限膨胀。
     - `importBlobs(blobs)`: 验证 MIME 与 SHA-256 完整性后恢复入内存 LRU。

---

### 3.5 `src/tools/` — 工具抽象、注册表与内置工作区工具

文件规划：`types.ts`, `registry.ts`, `builtins.ts`, `index.ts`

1. **`types.ts`**：
   - `TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/`
   - `ToolExecutionContext`:
     - `readonly env: ExecutionEnvironment`
     - `readonly signal: AbortSignal`
     - `readonly toolCallId: string`
     - `readonly media?: MediaService`
     - `readonly ui?: UiChannel`
   - `ToolResultOutput`: `{ readonly content: readonly (TextPart | ImagePart)[]; readonly isError?: boolean; readonly metadata?: Readonly<Record<string, unknown>> }`
   - `Tool<TInput = unknown>`:
     - `readonly name: string`
     - `readonly description: string`
     - `readonly inputSchema: Readonly<Record<string, unknown>>`
     - `readonly parallelSafe: boolean`
     - `readonly needsApproval?: boolean | ((input: TInput) => boolean)`
     - `parseArgs(rawJson: string): TInput`
     - `execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolResultOutput>`
   - `ToolProvider`:
     - `readonly id: string`
     - `loadTools(): Promise<readonly Tool[]>`
     - `dispose?(): Promise<void>`
   - `UiChannel`: `{ prompt(request: UiPrompt, signal?: AbortSignal): Promise<UiAnswer> }`
   - `defineTool(spec)` 辅助工厂：
     - 校验 `name` 符合 `TOOL_NAME_PATTERN`。
     - 调用 `z.toJSONSchema(spec.schema, { io: 'input', target: 'draft-07', unrepresentable: 'any' })`，移除 `$schema` 键，**并校验结果顶层为 `type: 'object'`（否则拒绝注册，确保兼容所有 OpenAI/vLLM tool schema 约束）**。
     - `parseArgs` 严格通过 `JSON.parse` + `spec.schema.safeParse` 验证并返回标准 `DagentError('INVALID_ARGUMENT', ...)`（不吞异常、不传透原始未知字段若 schema 为 `.strict()`）。

2. **`registry.ts`**：
   - `ToolRegistry`:
     - 维护已注册静态工具与动态 `ToolProvider` 加载状态。
     - `register(tool)` / `registerProvider(provider)` 原子性检查重名与工具名合法性，避免部分写入污染。
     - `ensureProvidersLoaded()`：幂等、并发安全的懒加载锁（单飞 Promise），失败时清理状态允许重试。
     - `listDefinitions(allowedNames?: ReadonlySet<string>)`：按字符**码点顺序（code-point order `a < b ? -1 : a > b ? 1 : 0`）** 确定性排序输出 `ToolDefinition[]`，确保模型 Prompt Cache 稳定。
     - `dispose()`：卸载并移除 provider 注册的工具，串行调用全部 `provider.dispose?.()`，收集多个错误并用 ES2021 `AggregateError` 抛出（单个错误原样重抛）。

3. **`builtins.ts`**：
   - `createWorkspaceTools(options?: { readOnly?: boolean; allowExec?: boolean })`：
     - `read_file` (`parallelSafe: true`): 支持 `path`, `offset?`, `limit?`。**关键边界**：返回文本及元数据，若生成续读游标，仅在 `content` 非空或确实存在后续行时计算正整数 `limit`（空文件不设 `limit: 0`）。
     - `glob` (`parallelSafe: true`): 支持 `pattern`, `cwd?`, `maxResults?`。
     - `grep` (`parallelSafe: true`): 支持 `query`, `path?`, `glob?`, `isRegex?`, `caseSensitive?`, `maxResults?`。
     - `write_file` (`parallelSafe: false`, 默认 `needsApproval: false` 由策略可调)。
     - `edit_file` (`parallelSafe: false`): 精确字符串替换（支持 `expectedReplacements?` 检验唯一性，找不到或歧义时返回明确错误文本或 `isError: true` 给模型自纠）。
     - `exec` (`parallelSafe: false`, 默认推荐策略可标 `needsApproval` 覆盖): 运行命令并返回 exitCode / stdout / stderr / timedOut / truncated。
     - `read_image`（M3，`parallelSafe: true`）：通过 `ctx.env.readFileBytes` 读图片并用 `ctx.media.register` 归一化注册为 `ImagePart` 返回给模型。
   - `createUiTools()`（M2）：
     - `ui_confirm`, `ui_text`, `ui_select`（`parallelSafe: false`）。
     - 存在 `ctx.ui` 时进程内直接挂起等待 `await ctx.ui.prompt(...)` 并返回结构化 `UiAnswer`；无 `ctx.ui`（无头模式）时通过运行时专用中断控制路径挂起该 tool call 并触发 `run.paused` 输出 `InterruptRequest` 供外部恢复。

---

### 3.6 `src/context/` — Prompt 组装、Cache-Aware 压缩与流水线

文件规划：`prompt.ts`, `compactor.ts`, `pipeline.ts`, `index.ts`

> **模块硬约束**：`context/` 严禁导入 `node:fs`，与 `provider/` 之间只能使用 `import type`！所有需要写磁盘的溢出操作一律通过调用方注入的 `storeArtifact` 回调执行。

1. **`prompt.ts`**：
   - `DEFAULT_SYSTEM_PROMPT`：精简 ~10 行通用 Agent 指令（实事求是、基于工具观测回答、安全边界提醒、禁止编造未观测输出）。
   - `assembleSystemPrompt(options?: { basePrompt?: string; useDefaultBase?: boolean; sections?: readonly (string | undefined)[]; maxLength?: number }): string`：清晰组合基础 prompt 与追加段落，过滤空段并规范分隔符。

2. **`compactor.ts`**：
   - `Compactor` 接口：
     ```ts
     export interface Compactor {
       maybeCompact(input: CompactionInput): Promise<CompactionOutput>;
     }
     ```
   - `CacheAwareCompactor`（唯一实现）：
     - 配置：`maxContextTokens`, `highWaterRatio`（默认 `0.85`）, `lowWaterRatio`（默认 `0.60`）, `minRecentMessages`（默认保留最近 `6` 条安全尾部）, `reserveOutputTokens`。
     - **核心原则（KV Cache 友好 + 结构原子性）**：
       1. 未达 `highWaterRatio * budget` 时**绝对零改动**原消息数组（保持 100% 前缀字节不变）。
       2. 超过高水位时，自旧向新划定归档切分点（goal <= `lowWaterRatio * budget`），并且切分点只能落在**完整轮次边界**：绝不能拆开 `assistant(toolCalls)` 与紧随其后的所有对应 `tool` 结果消息！
       3. 先尝试仅截短/折叠可安全裁剪的非尾部巨大工具回显文本（保留关键头部与溢出提示），仍超水位再将前缀整段归档摘要更新入 `summary` 并返回 `compactedMessageCount`。

3. **`pipeline.ts`**：
   - `prepareContext(options)`:
     - 接收 `{ systemPrompt, conversation, tools, tokenCounter?, maxToolResultChars?, storeArtifact?, imageTokenBudget?, compactor?, signal? }`。
     - 检查单条新工具结果是否超过 `maxToolResultChars`（如默认 `32_000`）：若超过且传入了 `storeArtifact`，将原文落盘至产物文件并用头尾预览 + `[full output saved to <path>; read with read_file]` 替换长文本。
     - 基于 `ImagePart` 元数据（`width`/`height` 估算视觉 patch token，无原生尺寸数据时采用保守固定估算值）计算视觉上下文开销，纳入总 token 估算。
     - 调用 `compactor?.maybeCompact(...)`（如触发则返回 `compactionResult` 供运行时发射 `context.compacted` 并同步持久化 `compactedMessageCount`）。

---

### 3.7 `src/runtime/` — 无状态 Runner、执行循环与并发调度

文件规划：`context.ts`, `channel.ts`, `persistence.ts`, `dispatcher.ts`, `steering.ts`, `interactions.ts`, `react-loop.ts`, `runner.ts`, `index.ts`

1. **`channel.ts`**：
   - `AsyncChannel<T>`：有界异步队列（默认容量 `256`）。
   - 生产者 `send(item)` 在队列满时提供异步等待背压，支持 `AbortSignal` 取消等待并防死锁。
   - **消费端保护（核心规则）**：`AsyncChannel` 实现 `AsyncIterable<T>`，当消费方使用 `for await (...)` 提前 `break` / `return` 或 `throw` 离开循环时，`iterator.return()` 必须立刻触发底层运行 `AbortController.abort()` 并关闭 channel，释放生产者背压等待。

2. **`persistence.ts`**：
   - `PersistenceSink` 接口：
     ```ts
     export interface PersistenceSink {
       commit(batch: ChangeBatch, signal: AbortSignal): Promise<void>;
     }
     ```
   - 内部单飞串行队列包装（确保同一 Run 内的 `ChangeBatch` 严格按顺序依次 awaited 提交；前序 commit 失败则中止后续提交并向上抛出 `DagentError('PERSISTENCE_ERROR', ...)`）。

3. **`dispatcher.ts`**：
   - 执行一批模型返回的 `toolCalls`：
     - **M2 批次前置审批**：执行前统一扫描需要审批的工具调用（工具自身 `needsApproval` 或 `ApprovalPolicy` 判定，且不在 `resolutions` 已有授权列表内）；若本批存在未裁决审批，立即中断进入 `pendingBatch` 挂起并返回所有待审项，避免工具执行到一半无法回滚。
     - **并发信号量 + 独占屏障**：
       - 连续一组 `parallelSafe: true` 的工具在同一并发信号量（默认 `maxToolConcurrency = 8`）下并发执行。
       - 遇到 `parallelSafe: false` 的工具时充当独占屏障：先等待前面并发工具全部 settle，再单独执行该非安全工具，然后再开启后续并发组。
     - **顺序写入**：无论工具实际完成顺序如何，最终产物 `ToolResultMessage[]` 严格按照原始 `toolCalls` 下标顺序组装。
     - **成对事件发射**：每个工具严格发射 `tool.started` -> 执行 -> `tool.completed`（含耗时、是否报错、截断摘要）。
     - **断点幂等恢复（M2）**：从 `pendingBatch` 恢复时，直接复用已记录在 `completedResults` 中的已完成结果（跳过重新执行！），仅对挂起触发审批通过或 UI 已回答的剩余调用继续调度执行，拒绝的调用生成明确 `isError: true` 工具消息。

4. **`steering.ts`**：
   - `SteeringQueue`：运行期间允许宿主通过句柄调用 `steer(message)` 追加插队引导信息（内部有界 FIFO）。
   - 提供 `drain()` 原子取出当前排队的所有 steering 消息并转为用户消息插入对话、发射 `steering.drained` 事件。
   - **退出保护不变量**：每当模型给出纯文本答复（无 `toolCalls`）准备结束当前 Run 前，必须检查 `drainSteering()`；若不为空，禁止退出而是把 steering 消息追加进对话继续下一轮推理！

5. **`interactions.ts`**：
   - 桥接工具中的交互请求与运行时 `UiChannel` / 无头中断：
     - 当存在 `UiChannel` 时直接转交并支持 `AbortSignal`；
     - 当不存在 `UiChannel` 时，构造专属可控中断信号使工具调度器将其纳入 `pendingBatch.pendingInterrupts` 并干净挂起，绝不当作普通异常崩溃。

6. **`context.ts` & `react-loop.ts`**：
   - `AgentLoop` 接口：`run(ctx: LoopContext): Promise<LoopOutcome>`，使用户可零侵入替换自定义 ReAct / Reflexion Loop。
   - `LoopContext` 提供给 Loop 策略的显式能力：
     - `runId`, `signal`, `conversation`（含恢复态支持），`usage`
     - `callModel(options?)`: **独自负责发射成对的 `turn.started` 与 `turn.completed` 事件、执行 `prepareContext`、流式转发 `model.delta` / `model.reasoning_delta`、累加 `TokenUsage`、并实时检查压缩触发**。
     - `executeToolCalls(assistantMessage)`: 调用 dispatcher 执行工具并处理挂起状态。
     - `emit(event): Promise<void>`: 向 `AsyncChannel` 发射事件。
     - `drainSteering()`: 检查并注入插队引导。
     - `commitTurn(delta)`: 触发 `PersistenceSink.commit`（如有）。
   - `ReactLoop`：标准循环（maxTurns 保护、调用模型 -> 有 toolCalls 则 executeToolCalls，若 paused 立即返回 paused 态，否则追加消息并循环；无 toolCalls 则先 drainSteering，若空则成功返回最终答案）。

7. **`runner.ts`**：
   - 薄门面 `createRunner(config)` / `class Runner`：
     - `run(input)` -> `{ readonly runId: string; readonly events: AsyncIterable<RunEvent>; readonly result: Promise<RunOutcome>; readonly steer: (msg: string | readonly (TextPart | ImagePart)[]) => void; readonly abort: (reason?: string) => void }`
     - **关键启动顺序（Preflight）**：在发射 `run.started` **之前**，必须完成输入校验（Zod schema if checkpoint / resume）、`registry.ensureProvidersLoaded()`、`allowedTools` 白名单合法性检查，并锁定本次 run 的不可变快照；Preflight 失败时直接 reject `result` 并结束流（不发射孤立无尾的 `run.started`）。
     - **终态事件与生命周期不变量**：
       - 内层 `try/catch` 仅捕获循环体内部执行并映射为 `completed | paused | aborted | failed`；
       - 确定性清理结束后，在**内层 `try/catch` 之外**的单一出口通过 `switch (outcome.status)` 发射唯一的终态事件（`run.completed` / `run.paused` / `run.aborted` / `run.failed`）并关闭 channel（若失败发生于 channel emit 之前确保 channel 不悬挂）；
       - `Runner` 追踪 `activeRuns: Set<Promise<void>>`，调用 `runner.close()` 时阻止新 run 启动、中止进行中的 runs、**等待全部 `activeRuns` settle 完毕**，再释放 `toolRegistry.dispose()` 与 `env.dispose?.()`，多个异常使用 `AggregateError` 汇总抛出。

---

### 3.8 `src/mcp/` & `src/skills/` & `src/testing/`（M4 / M1）

1. **`src/mcp/index.ts`（M4）**：
   - 基于 `@modelcontextprotocol/client@^2.5.0` 的 `McpToolProvider implements ToolProvider`。
   - 支持 stdio 与 Streamable HTTP / SSE 传输封装。
   - **安全与并发默认值**：MCP 远端工具默认 `parallelSafe: false`（需显式配置白名单工具才允许并发），工具名冲突时支持确定性前缀命名空间校验并通过 `TOOL_NAME_PATTERN` 检查；内置单 MCP server 并发限流（信号量）；若 MCP tool 返回图片内容块，通过 `ctx.media?.register(...)` 转入本地媒体管线而非把超长 base64 直接当文本喂给模型；`dispose()` 可靠断开客户端连接。

2. **`src/skills/`（M4）**：
   - `types.ts`: `SkillSummary`, `SkillDocument`, `SkillStore` (`list()`, `get(name)`, `readResource?(name, resourcePath)`)。
   - `fs-store.ts`: `FsSkillStore implements SkillStore`：
     - 扫描给定只读根目录列表中的 `SKILL.md`，解析 lightweight YAML frontmatter（仅抽取 `name`, `description`, 可选元信息；零重型 YAML 依赖或有限安全子集解析器）。
     - 严格使用 `lstat` + `realpath` + `isPathInside` 验证技能目录与资源路径读取，绝不允许读取技能根目录外的 symlink 或 `../` 逃逸。
   - `tools.ts`: `createSkillToolProvider(store: SkillStore)` 注册两个只读工具：`skill_list`（`parallelSafe: true`）与 `skill_view`（`parallelSafe: true`，支持返回正文及指定 `resourcePath`）。

3. **`src/testing/`（M1）**：
   - `mock-provider.ts`: `createMockProvider(turns)`，支持模拟流式 text delta、reasoning delta、tool calls、usage（含 cached tokens）、错误注入与请求断言采集。
   - `memory-env.ts`: `createMemoryEnvironment(files?)`，纯内存完整实现 `ExecutionEnvironment`（含路径规范化、`readFile`/`glob`/`grep`/`writeFile`/`storeArtifact`/模拟 `exec` handler）。

4. **`src/index.ts`（公开 API 门面）**：
   - 仅从核心 7 模块（`protocol`, `environment`, `provider`, `media`, `tools`, `context`, `runtime`）重导出公开类、工厂、常量与类型。
   - **严格禁止** 导入/导出 `mcp`, `skills`, `testing` 或内部边界校验 helper（`canonicalizeSafePath`, `isPathInside`, `assertCommandAllowed`, `sanitizeEnv`）。

---

## 4. 已验证关键不变量与避坑清单

以下清单全部总结自本项目的独立代码审查与 GitHub Actions Node 22/24 CI 实测，实施时必须 100% 遵守：

1. **禁用 `SuppressedError`**：Node `22.x` 未默认启用 `SuppressedError`，会直接抛出 `ReferenceError: SuppressedError is not defined`。多错误归并必须使用标准 ES2021 **`AggregateError`**（单个错误直接抛出，多个错误用 `new AggregateError(errors, message)`）。
2. **`lstat` 与 `realpath` 严禁合写进同一 `try/catch (ENOENT)`**：悬空符号链接（例如 `.dagent-artifacts -> /etc/nonexistent`）会使 `lstat` 成功但 `realpath` 抛 `ENOENT`。必须先 `lstat`：仅当 `lstat` 本身报 `ENOENT` 且 `allowMissing: true` 时才向上探测父目录 `realpath`；若 `lstat` 成功但 `realpath` 失败，立即判定 `BOUNDARY_VIOLATION`。
3. **路径包含判断禁止字符串 `startsWith`**：`/workspace-secret` 与 `..foo` 会欺骗简单的前缀判断。必须先 `realpath` 规范化两边再使用 `path.relative(rootReal, targetReal)` 判定。
4. **`read_file` 空文件与 `ResultCursor` 正数契约**：`ResultCursorSchema` 约束 `limit >= 1`；空文件或 EOF 读取不得生成 `limit: 0`（无可读内容时不附带无效续读游标，或 `nextOffset` 为 `undefined`）。
5. **`glob` / `grep` 的 `truncated` Off-by-One 避坑**：当 `maxResults = N` 而恰好存在 `N` 条匹配时，`truncated` 必须为 `false`！必须多探测 1 条（即 `maxResults + 1`）来精确决定 `truncated` 后截断至 `N`。Node `fs.promises.glob` 的 `exclude` 选项接收**相对路径字符串**。
6. **`exec` 流截断与进程组清理**：不可用原始 `Buffer.concat` 后直接 `.toString('utf8')` 截断（会切断多字节中文字符产生 U+FFFD 乱码）；必须结合 `StringDecoder('utf8')` 与逐块字节计量。超时/中断清理函数必须幂等（避免两次 `SIGKILL` / 双重 `clearTimeout`），超时数值必须先经 `Number.isFinite` 校验并限制合理上下限，Node POSIX 启动用 `detached: true` 并 kill `-child.pid`。
7. **`z.toJSONSchema` 适配要点（Zod 4）**：使用 `z.toJSONSchema(schema, { io: 'input', target: 'draft-07', unrepresentable: 'any' })`；带 `.default()` 的可选输入字段不会进入 `required`；发送给模型前剥离 `$schema` 属性并断言顶层 schema 的 `type === 'object'`。
8. **`Runner` 启动 Preflight 与 `close()` 排空**：必须在发出 `run.started` 前执行完成 `ensureProvidersLoaded()` 与 `allowedTools` 校验；`runner.close()` 必须先禁止新 run 并中止旧 run，**await 所有进行中的 `activeRuns` 结束**后才释放 `ToolRegistry` 和 `ExecutionEnvironment`。
9. **`callModel()` 单一职责与事件配对**：由 `callModel()` 统一掌管 `turn.started` / `turn.completed` 发射、流式 delta 与 usage 累积，Loop 层不重复发 turn 事件；每调用一个工具保证严格配对 `tool.started` / `tool.completed`。
10. **终态事件发射放在内层 `try/catch` 之外**：避免在事件发送期间或收尾逻辑出现二次异常导致双发终态事件或遗漏释放通道。
11. **`AsyncChannel` 消费方早退清理**：外部 consumer 在 `for await (const ev of run.events)` 中提前 `break` 返回时，`return()` 钩子必须同步中断 run（abort controller）并唤醒阻塞中的 `send()`，防止后台模型流和进程泄漏。
12. **Checkpoint 中断与持久化边界不变量**：当 `status === 'paused'` 返回无头中断给调用方前，必须确保 `checkpoint` 已包含截至当前轮次的完整 `pendingBatch`（已完成的 `completedResults` 与待决 `pendingInterrupts`），且若配置了 `PersistenceSink`，最后一批变更已串行提交落盘后再发出 `run.paused`。

---

## 5. 4 阶段垂直切片实施路线（M1 → M2 → M3 → M4）

每个阶段完成时均需新增对应单测与集成测试，通过 `pnpm check`（含 `tests/architecture.test.ts`）与 `dist/` ESM 冒烟验证。

### Milestone 1（M1）：工程底座、AST 守卫与端到端最小可用 Agent

- **交付内容**：
  1. `package.json`, `tsconfig.json`, `tsconfig.build.json`, `biome.json`, `.github/workflows/ci.yml`。
  2. `tests/architecture.test.ts`（9 项 TypeScript AST 静态边界与零环守卫完整落地）。
  3. `src/protocol/`（错误模型、核心手写类型、Zod v4 边界校验、基础 `aggregateErrors`）。
  4. `src/environment/`（`ExecutionEnvironment`, `LocalEnvironment`, `boundary.ts` 完整路径/命令/env/UTF-8 exec 防护）。
  5. `src/provider/`（`ChatCompletionsProvider`, `sse.ts`, `reasoning.ts`, 首字节前退避重试）。
  6. `src/tools/`（`defineTool`, `ToolRegistry`, `read_file`/`write_file`/`edit_file`/`glob`/`grep`/`exec`）。
  7. `src/context/`（`DEFAULT_SYSTEM_PROMPT`, `assembleSystemPrompt`, 基础 `prepareContext`）。
  8. `src/runtime/`（`AsyncChannel`, 基础 `dispatcher` 并发执行, `ReactLoop`, `Runner` prefight + `close()` 等待）。
  9. `src/testing/`（`createMockProvider`, `createMemoryEnvironment`）与 `src/index.ts`。
- **测试要求**：
  - `architecture.test.ts` 全项绿灯；
  - `environment.test.ts` 覆盖悬空符号链接、兄弟目录前缀绕过、命令拦截、敏感 env 脱敏、UTF-8 多字节截断、`off-by-one` truncated、进程组超时与 abort；
  - `provider.test.ts` 覆盖流式分片、`<think>` 跨块、ToolCall JSON 拼接、首字节前后重试语义与 apiKey 不泄露；
  - `tools.test.ts` & `runtime.test.ts` 覆盖工具校验、并发排序写回、流提前 `break` 清理、`close()` 排空与完整端到端 Mock Agent 对话回合。

### Milestone 2（M2）：持久流转、恢复断点、Steering 与人机交互

- **交付内容**：
  1. `PersistenceSink` 顺序串行 `commit(batch, signal)` 集成至 `Runner` 与每回合关键节点；
  2. `SteeringQueue` 实现及退出前 `drainSteering` 强制循环；
  3. 批次前置审批聚合（同批未决审批拦截在任何工具副作用发生之前）；
  4. `ToolDispatcher` 并发信号量（上限 `8`）+ `parallelSafe: false` 独占屏障；
  5. 完整 `RunCheckpoint` + `pendingBatch` 幂等恢复（跳过已成功 `completedResults`、注入 `InterruptResolution` 恢复挂起调用、拒绝时构造错误 ToolResult 给模型）；
  6. `createUiTools()`（`ui_confirm`, `ui_text`, `ui_select`）与进程内 `UiChannel` / 无头 `run.paused` 双向支持；
  7. Server Prompt Cache Usage（`cachedInputTokens` / `cacheCreationInputTokens`）完整统计透传。
- **测试要求**：
  - 前置审批阻断同批写工具副作用验证；
  - 并发信号量与写屏障执行顺序实测（时间戳/顺序记录断言）；
  - 无头审批 + UI 工具挂起 -> 序列化 checkpoint -> Zod 校验 -> 恢复继续完成 `RunOutcome`（含已执行工具幂等不重复执行验证）；
  - `PersistenceSink` 顺序提交与失败传播验证；
  - 模型给出纯文本同时注入 `steer()` 触发继续运行而非直接结束的验证。

### Milestone 3（M3）：Cache-Aware 上下文压缩、媒体管线与 Responses API

- **交付内容**：
  1. `CacheAwareCompactor` 实现（高低水位、保留未改前缀、永不破坏 `assistant <-> tool` 配对、先长回显修剪再前缀归档）；
  2. `prepareContext` 超长工具输出通过 `storeArtifact` 溢出落盘 + 预览替换 + `ImagePart` 视觉 token 预算计算；
  3. `src/media/` 完整交付（`codec.ts` 魔数/头部宽高解析 + 动态 `import('sharp')` 按需缩放 + `store.ts` SHA-256 LRU + `exportBlobs` / `importBlobs` 配额限制）；
  4. `read_image` 内置工具、`ChatCompletionsProvider` 历史图片 `toDataUrl` 编码，与 M2 checkpoint 图片跨进程还原；
  5. `ResponsesProvider`（`/v1/responses`）与 `ChatCompletionsProvider` 可选 vLLM `/tokenize` 计数支持。
- **测试要求**：
  - `CacheAwareCompactor` 对话前缀字节一致性与工具配对完整性 Fuzz/边界测试；
  - 超长工具结果落盘测试（验证 `context` 绝不调用 `node:fs`）；
  - 图片编码/宽高提取、无 `sharp` 时超限清晰报错与有/模拟 `sharp` 缩放、`mediaBlobs` 导出字节上限测试；
  - `ResponsesProvider` 流式事件/ToolCall/Reasoning 与 `/tokenize` 单元测试。

### Milestone 4（M4）：MCP 客户端集成与只读 Skills 扩展

- **交付内容**：
  1. `src/mcp/index.ts`：`McpToolProvider` 基于 `@modelcontextprotocol/client@^2.5.0`（stdio / HTTP、并发信号量、默认 `parallelSafe: false`、工具名规范化检查、图片块自动注册 `ctx.media`、`dispose()` 断连）；
  2. `src/skills/`：`SkillStore` 接口、`FsSkillStore` 只读目录扫描与 YAML frontmatter 轻量解析、严格 symlink 边界防护、`createSkillToolProvider`（`skill_list`, `skill_view`）；
  3. `package.json` 增补 `./mcp` 与 `./skills` exports，CI 冒烟脚本纳入新入口，更新 `architecture.test.ts` 验证 M4 新增边界（`mcp` 独占 `@modelcontextprotocol/*`、`skills` 只读 `node:fs` 且 `src/index.ts` 不引用两者）。
- **测试要求**：
  - 模拟 MCP client 传输测试工具发现、调用、并发控制、图片转入 `MediaService` 与 `dispose()`；
  - `FsSkillStore` 正常加载、资源读取以及 symlink 逃逸/`../` 攻击拦截测试；
  - 完整 `pnpm check` 与 4 个入口（`.`, `./testing`, `./mcp`, `./skills`）的 `dist/` 冒烟导入全绿。
