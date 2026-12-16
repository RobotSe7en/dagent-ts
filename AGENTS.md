# AGENTS.md

Engineering constitution and automated architectural constraints for `dagent-ts`.

> `../dagent` (Python SDK) is a functional reference only. Never port its legacy architecture, DAG engine, implicit global state, or backward-compatibility shims. See [PLAN.md](./PLAN.md) for the complete module contracts and M1–M4 implementation plan.

## 1. Engineering Principles

- **Understand before modifying**: Read relevant modules, callers, interfaces, tests, and docs before editing. Verify platform/tool behavior empirically; never fabricate symbol names, file paths, or command outputs. Stay within scope.
- **High cohesion, low coupling**: Organize modules by responsibility and reason to change (never create a `src/types/` dumping ground). Cross-module imports must target the sibling module's `index.js` barrel only. Maintain zero circular dependencies at both file and module level. Separate mechanism from policy without introducing empty pass-through wrappers.
- **KISS, YAGNI, DRY, Composition, SLAP**: Use hand-written `readonly` TypeScript types/unions on hot paths; use Zod strictly at untrusted boundaries (`RunCheckpoint`, `ConversationState`, `InterruptResolution`, model tool arguments). Keep functions focused at a single abstraction level with shallow nesting and early returns.
- **Correctness, Reliability & Security**: Enforce explicit invariants and failure semantics. Never silence errors with empty catch blocks or fake success values. Preserve full error chains via `DagentError` (`code`, `retryable`, `cause`) and ES2021 `AggregateError`. Protect `apiKey` and secret environment variables. Bound channels/buffers, drain and dispose resources deterministically, and support strict `AbortSignal` cancellation.

## 2. Runtime, Tooling & Gate Commands

- **Runtime**: Node.js `>=22.12.0` (verified on `v24.13.0`; CI matrix tests Node `22` and `24`), `pnpm` (`10.x`), native ESM (`"type": "module"`).
- **Language & Compiler**: TypeScript `^6.0.3` (`tsconfig.json` for `src` + `tests` with `noEmit: true`; `tsconfig.build.json` for `src` -> `dist/`).
  - Required options: `"target": "es2024"`, `"lib": ["ES2024"]`, `"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"types": ["node"]`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`, `"noFallthroughCasesInSwitch": true`, `"noUnusedLocals": true`, `"noUnusedParameters": true`, `"verbatimModuleSyntax": true`, `"erasableSyntaxOnly": true`.
  - No `enum`, no `namespace`, no TypeScript constructor parameter properties (`erasableSyntaxOnly`).
- **Dependencies**:
  - Single runtime dependency: `zod@^4.2.0`.
  - Optional peer dependencies (`peerDependencies` + `peerDependenciesMeta.*.optional: true`, never `optionalDependencies`): `@modelcontextprotocol/client@^2.5.0`, `sharp@^0.35.0`.
  - Dev dependencies: `@biomejs/biome@^2.6.11`, `@types/node@^24.0.0`, `typescript@^6.0.3`, `vitest@^5.1.2`.
- **Linter / Formatter**: `@biomejs/biome@^2.6.11` (`pnpm lint`, `pnpm format`).
  - Biome 2.6 schema uses `files.includes: ["**", "!dist", "!node_modules", "!coverage"]`, `domains: { project: "recommended", types: "recommended" }`, `rules: { preset: "recommended", ... }` (never `recommended: true`), `nursery.noFloatingPromises: "error"`, `correctness.noUnusedVariables` with `options: { ignoreUsingDeclarations: true }`, `style.useImportType: "error"`, `suspicious.noExplicitAny: "error"`, and `suspicious.noEmptyBlockStatements: "error"`.
  - Note: Biome also validates and formats YAML files (e.g. `.github/workflows/ci.yml`).
- **Tests & Build**:
  - Tests: `vitest` (`pnpm test`).
  - Build: `tsc -p tsconfig.build.json` (`pnpm build`), emitting `.js` and `.d.ts` into `dist/`.
  - **Mandatory Full Gate**: Always verify changes with `pnpm check` (`pnpm lint && pnpm typecheck && pnpm test && pnpm build`) plus an ESM import smoke test against built `dist/` entrypoints.

## 3. Module Boundaries & Allowed Dependencies

Every production module under `src/<module>/` exposes public symbols via `src/<module>/index.ts`. Internal submodules must never be imported from outside their module directory. Root `src/index.ts` is the public barrel for the core 7 modules only.

| Module         | Allowed Internal Dependencies                                                                  | Infrastructure Rules                                                         |
| -------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `protocol`     | `[]`                                                                                           | Zero `node:*` imports; zero `Buffer` identifier                              |
| `environment`  | `['protocol']`                                                                                 | Only module allowed `node:child_process`; `node:fs` allowed                  |
| `provider`     | `['protocol']`                                                                                 | No `node:fs`, no `node:child_process`                                        |
| `media`        | `['protocol']`                                                                                 | Only module allowed dynamic `import('sharp')`; no `node:fs`                  |
| `tools`        | `['protocol', 'environment']`                                                                  | No `node:fs`, no `node:child_process`                                        |
| `context`      | `['protocol', 'provider']` (`provider` must be `import type`)                                  | No `node:fs`, no `node:child_process`                                        |
| `runtime`      | `['protocol', 'provider', 'environment', 'tools', 'context', 'media']`                         | Composition root; no `node:fs`, no `node:child_process`                      |
| `mcp`          | `['protocol', 'tools']`                                                                        | Only module allowed `@modelcontextprotocol/*`; no `node:fs`                  |
| `skills`       | `['protocol', 'tools']`                                                                        | Read-only `node:fs` with `realpath` boundary checks; no `node:child_process` |
| `src/index.ts` | Core 7 modules (`protocol`, `provider`, `environment`, `tools`, `context`, `media`, `runtime`) | Never import `mcp`, `skills`, or `testing`; never leak internal helpers      |
| `testing`      | Core 7 modules                                                                                 | Never imported by any production module under `src/`                         |

All constraints in this table—plus file/module acyclicity and `package.json` `exports` parity—must be enforced automatically by `tests/architecture.test.ts` using TypeScript AST parsing (`ts.createSourceFile`).

## 4. Hard Prohibitions & Verified Invariants

- **Never use `SuppressedError`**: Node `22` throws `ReferenceError: SuppressedError is not defined` (unflagged only in Node `24+`). Always aggregate multiple cleanup/disposal errors with standard ES2021 `AggregateError` (rethrow single error directly; wrap `errors.length > 1` in `new AggregateError(errors, ...)`).
- **Never use implicit global context or dynamic module escape hatches**: Ban `node:async_hooks` (`AsyncLocalStorage`), `process.getBuiltinModule`, `module.createRequire`, and package self-imports (`dagent-ts` / `dagent-ts/*`) in `src/`. Always pass `RunContext` and `AbortSignal` explicitly.
- **Never leak internal security helpers from barrels**: `src/environment/index.ts` and `src/index.ts` must not export internal helpers such as `resolveWorkspacePath`, `canonicalizeSafePath`, `assertCommandAllowed`, `sanitizeEnv`, or `assertValidToolName`.
- **Zod JSON Schema for model tools**: Convert schemas using `z.toJSONSchema(schema, { io: 'input', target: 'draft-07', unrepresentable: 'any' })`, strip `$schema`, and verify top-level `type === 'object'`.
- **Filesystem & Process Safety (`LocalEnvironment` & `FsSkillStore`)**:
  - Separate `lstat` (may fail with `ENOENT` on nonexistent write targets) from `realpath` (failure after `lstat` succeeds indicates a dangling symlink and must throw `BOUNDARY_VIOLATION`).
  - Use segment-aware `isPathInside(root, target)` (via `path.relative`) so sibling prefixes like `/ws-other` or `..foo` are never treated as inside `/ws`.
  - Validate `stat.isFile()`, enforce `maxFileReadBytes` caps, block dangerous shell commands, strip sensitive env vars (`*KEY*`, `*SECRET*`, `*TOKEN*`, `*PASSWORD*`), decode streamed output chunks safely with `StringDecoder`, cap captured bytes cleanly, and terminate detached POSIX process groups idempotently on timeout or `AbortSignal`.
- **No secret leakage**: Never expose `apiKey` or filtered environment variables in errors, metadata, events, logs, or checkpoints.
