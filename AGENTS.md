# AGENTS.md

`dagent-ts` 的工程宪法与架构边界约束文档：同时规定**无法被 Lint、类型检查或自动化测试完全替代的设计判断与协作规范**，以及由 CI 与架构测试强制落地的技术红线。

> `../dagent`（Python SDK）仅作为功能边界参考，**严禁搬运其历史架构、DAG 引擎、隐式全局状态或向后兼容垫片**。完整模块契约与 M1–M4 实施计划见 [PLAN.md](./PLAN.md)。

---

## 1. 开发约束与工程判断规范（测试 / Lint 无法自动替代的要求）

> **总则**：构建正确、可靠、安全、易理解、可维护的软件。结合实际需求运用软件工程原则，不为展示设计模式而增加复杂度。

### 1.1 先理解，再修改

- **先读后改**：修改前阅读相关代码、调用方、接口、测试和项目文档，理解现有设计及约束。
- **排查不一致**：实现、测试与文档不一致时，应调查原因，不假定任何一方必然正确。
- **在授权范围内推进**：围绕用户要求在已有授权范围内推进。先通过现有资料解决疑问；只有尚未解决的问题实质影响任务目标、兼容性、授权范围或难以撤销的决定时，才向用户澄清；已获授权的工作不重复请示。
- **严守事实与需求约束**：满足明确的功能、安全、兼容、性能和资源要求；在本文件及工程文档中补充已知的运行平台、模块边界、构建与测试命令等必要约束，不得编造运行平台、模块边界、符号名、文件路径或命令输出。

### 1.2 模块化与架构设计

- **高内聚、低耦合**：采用模块化设计，将密切相关的行为集中在一起，减少模块之间不必要的依赖。按照职责和变化原因划分模块，不按文件类型、代码行数或执行步骤机械切分（严禁创建 `src/types/` 倾倒目录）。跨模块导入必须仅指向兄弟模块的 `index.js` 出口，并保持文件级与模块级零循环依赖。
- **单一职责与关注点分离**：每个模块应有明确用途。业务规则、界面交互、数据存储和外部服务等职责需要独立变化时，应适当分离，提高可理解性和可维护性。既避免巨型模块，也避免拆成大量没有实际作用的包装层。
- **封装与信息隐藏**：通过封装和信息隐藏保护模块内部实现。对外提供小而清晰的接口，隐藏内部数据表示和实现细节。明确接口契约（输入、输出、错误、副作用和兼容约定），不绕过接口直接操作其他模块的内部状态。
- **清晰依赖方向**：高层业务逻辑容易被易变基础设施牵制时，运用依赖倒置，通过适当抽象隔离具体实现。不要求每个依赖都增加接口、适配器或分层。区分代码依赖、运行时调用和数据流。
- **内核稳定与机制/策略分离**：真正共用的机制优先复用已有实现，确有需要再提取为公共模块；场景特定的决策由各自组件负责。机制与策略需要独立演进时再适当分离。领域策略也可能属于核心，不强制把所有策略都放在外层。

### 1.3 抽象、复用与函数设计

- **KISS 与 YAGNI**：选择能够完整满足当前要求的最简单方案，不为假想需求提前搭建框架或扩展体系。抽象应服务于真实概念、实际变化、有意义的重复或必要边界。
- **DRY（消除知识重复）**：重点消除同一知识和规则的重复，而非仅仅合并相似代码。现有能力的语义和行为适用时，优先复用。不将无关行为强行抽成共性，适度重复可能比错误复用更合理。
- **组合优于继承**：优先采用组合，通过组合职责明确的能力实现功能，避免过深的继承层级。继承关系确实适用且子类型能够保持约定行为时，才使用继承。接口保持专注，不让使用方依赖不需要的能力。
- **函数设计与 SLAP（单一抽象层次）**：函数保持职责集中，高层函数表达意图和流程，底层函数实现细节。命名清楚，输入、输出、错误和副作用明确。通过适当类型或数据结构约束表达有效状态和必需值（热路径使用手写 `readonly` TypeScript 类型与可辨识联合；Zod 仅用于不可信边界：`RunCheckpoint`、`ConversationState`、`InterruptResolution`、模型工具参数）。避免深层嵌套和无意义的转发函数，不仅凭行数或函数长度判断质量。

### 1.4 正确性、可靠性与安全

- **显式不变量与真实故障语义**：明确必须始终满足的规则（不变量）以及操作失败时的处理方式。在系统边界验证不可信输入，保留完整错误上下文（`DagentError` 含 `code`、`retryable`、`cause` 与 ES2021 `AggregateError`），不通过静默捕获（如空 `catch` 块）、任意默认值或虚假成功掩盖故障。
- **密钥保护与安全默认值**：保护密钥和敏感数据（`apiKey` 与敏感环境变量），遵循最小权限和安全默认值（例如 MCP 远端工具默认 `parallelSafe: false`、工作区边界严格默认拦截）。
- **并发、异步与外部操作可靠性**：按实际需要处理超时、取消（显式 `AbortSignal`）、安全重试（如 Provider 仅在首字节前按条件重试）、幂等性（如 `pendingBatch` 恢复与进程组终止）、顺序（工具结果保序写回、`PersistenceSink` 串行提交）、背压（有界 `AsyncChannel`）、部分失败和恢复。
- **明确所有权与确定性资源生命周期**：明确共享数据由谁修改，资源由谁创建和释放；失败或取消后正确清理（如 `close()` 等待活跃运行排空后再释放工具与环境），并遵守资源限制（文件读取上限、命令输出截断上限、媒体 LRU 与 Checkpoint 字节配额）。

---

## 2. 运行平台、工具链与验证命令

- **运行时**：Node.js `>=22.12.0`（已在 `v24.13.0` 验证；CI 矩阵测试 Node `22` 与 `24`），`pnpm`（`10.x`），原生 ESM（`"type": "module"`）。
- **语言与编译器**：TypeScript `^6.0.3`（`tsconfig.json` 覆盖 `src` + `tests` 并设 `noEmit: true`；`tsconfig.build.json` 将 `src` 编译输出至 `dist/`）。
  - 必需编译选项：`"target": "es2024"`, `"lib": ["ES2024"]`, `"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"types": ["node"]`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`, `"noFallthroughCasesInSwitch": true`, `"noUnusedLocals": true`, `"noUnusedParameters": true`, `"verbatimModuleSyntax": true`, `"erasableSyntaxOnly": true`。
  - 禁止使用 `enum`、`namespace` 及 TypeScript 构造器参数属性（`erasableSyntaxOnly`）。
- **依赖约束**：
  - 唯一运行时依赖：`zod@^4.2.0`。
  - 可选对等依赖（必须写在 `peerDependencies` 且在 `peerDependenciesMeta.*.optional` 中标为 `true`，严禁写入 `optionalDependencies`）：`@modelcontextprotocol/client@^2.5.0`、`sharp@^0.35.0`。
  - 开发依赖：`@biomejs/biome@^2.6.11`、`@types/node@^24.0.0`、`typescript@^6.0.3`、`vitest@^5.1.2`。
- **Linter / Formatter**：`@biomejs/biome@^2.6.11`（`pnpm lint`、`pnpm format`）。
  - Biome 2.6 schema 必须使用 `files.includes: ["**", "!dist", "!node_modules", "!coverage"]`、`domains: { project: "recommended", types: "recommended" }`、`rules: { preset: "recommended", ... }`（严禁使用已废弃的 `recommended: true`）、`nursery.noFloatingPromises: "error"`、`correctness.noUnusedVariables`（配 `options: { ignoreUsingDeclarations: true }`）、`style.useImportType: "error"`、`suspicious.noExplicitAny: "error"` 以及 `suspicious.noEmptyBlockStatements: "error"`。
  - 注意：Biome 同样会校验并格式化 YAML 文件（如 `.github/workflows/ci.yml`）。
- **测试与构建**：
  - 测试：`vitest`（`pnpm test`）。
  - 构建：`tsc -p tsconfig.build.json`（`pnpm build`），输出 `.js` 与 `.d.ts` 至 `dist/`。
  - **强制全量门禁**：每次提交或完成改动前，必须执行 `pnpm check`（`pnpm lint && pnpm typecheck && pnpm test && pnpm build`）并对构建产物 `dist/` 各入口执行 ESM 导入冒烟检查。

---

## 3. 模块边界与允许依赖矩阵

`src/<module>/` 下每个生产模块只能通过 `src/<module>/index.ts` 对外暴露公共符号；任何模块不得从外部深路径导入兄弟模块内部子文件。根入口 `src/index.ts` 仅汇聚核心 7 个模块。

| 模块 | 允许的内部模块依赖 | 基础设施与边界规则 |
| --- | --- | --- |
| `protocol` | `[]` | 零 `node:*` / 内置模块导入；禁止出现 `Buffer` 标识符 |
| `environment` | `['protocol']` | 唯一允许使用 `node:child_process` 的模块；允许 `node:fs` |
| `provider` | `['protocol']` | 禁止 `node:fs`、禁止 `node:child_process` |
| `media` | `['protocol']` | 唯一允许动态 `import('sharp')` 的模块；禁止 `node:fs` |
| `tools` | `['protocol', 'environment']` | 禁止 `node:fs`、禁止 `node:child_process` |
| `context` | `['protocol', 'provider']`（对 `provider` 仅限 `import type`） | 禁止 `node:fs`、禁止 `node:child_process` |
| `runtime` | `['protocol', 'provider', 'environment', 'tools', 'context', 'media']` | 组合根；禁止 `node:fs`、禁止 `node:child_process` |
| `mcp` | `['protocol', 'tools']` | 唯一允许使用 `@modelcontextprotocol/*` 的模块；禁止 `node:fs` |
| `skills` | `['protocol', 'tools']` | 仅限带 `realpath` 边界检查的只读 `node:fs`；禁止 `node:child_process` |
| `src/index.ts` | 核心 7 模块（`protocol`, `provider`, `environment`, `tools`, `context`, `media`, `runtime`） | 严禁导入 `mcp`、`skills` 或 `testing`；严禁泄露内部安全辅助函数 |
| `testing` | 核心 7 模块 | 严禁被 `src/` 下任何生产模块导入 |

以上依赖矩阵的全部约束——以及文件级/模块级零环检测与 `package.json` `exports` 一致性——必须由 `tests/architecture.test.ts` 通过 TypeScript AST 解析（`ts.createSourceFile`）自动校验。
