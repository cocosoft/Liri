// MIT License
// Copyright (c) 2026 190615273@qq.com

# app 残留 / 重复审计（第三轮）：workflow 迁出后的复核与清理方案

- **状态**：✅ **P0 / P1 / P3 已执行（2026-12-08）；P2 已执行（2026-12-16）** —— 审计读数与后续方案见下
- **前置**：第一轮 [app-residue-audit-and-cleanup.md](./app-residue-audit-and-cleanup.md)、第二轮 [app-residue-audit-round2.md](./app-residue-audit-round2.md)、workflow 已迁出为 `packages/workflow`（`e4bed14e7`）
- **目标**：回答 ① app 内是否还有**未迁移**实现；② 是否存在**重复**；③ 给出可执行的清理方案。

---

## 1. 审计读数（2026-12-08）

| 检查 | 方法 | 读数 |
|---|---|---|
| 逐字节重复 | `app/src` + `packages/*/src` 全部 `.ts/.tsx`（>500B）SHA-256 分组 | 4481 文件，**0 组** |
| 近似重复 | 18 组同名可疑文件（agentMemory / SessionMemoryManager / TokenEstimator / ToolResultBudget / ConfigLoader / gracefulShutdown / MigrationService / UnifiedSearchService / AuditReport / attachments / DenialTracker / HeartbeatManager / pendingToolCalls / liveEvents / orchestrationEvents 等）去注释/import 后 Jaccard | **最高 0.139**（均 < 0.45 阈值），均为不同实现 |
| 六域实现残留 | `MCP*` / `Skill*` / `Plugin*` 实现类在 `app/src` | **0 命中** |
| workflow 残留 | `app/src/modules/workflow`、`@modules/workflow` | **均已不存在** |
| 纯 re-export shim | 非 index 文件，语句全为 import/export-from | 29 个；**28 个有 1–118 个消费者**，仅 `cli/exports.ts` 为 0 |
| 零入边文件 | TypeScript 模块解析（含相对/别名/动态 import）+ 过滤测试/入口/commands | 原始 370 → 过滤后 **228**（其中大量为字符串注册/惰性加载的误报，见 §4） |
| 空目录 | `app/src` 递归 | **5 个** |

> **结论**：不存在第二套实现，也没有实质重复。app 侧剩余问题是「少量未下沉的大模块」+「死代码与空目录」。

---

## 2. 未迁移（按可迁性排序）

| 候选 | 体量 | 依赖现状 | 判定 |
|---|---|---|---|
| `app/src/knowledge` | 74 文件 / 21.5k 行 | 强依赖 `@modules/ai`（modelRouter / EmbeddingManager / AIService） | **可下沉，但要先抽 `AIProviderPort`**；收益最大，建议作为下一专项 |
| `app/src/tools` | 205 文件 / 50.5k 行 | 与权限门、沙箱、审批强耦合 | **暂缓**：属安全面改造，另立专项 |
| `app/src/acp` | 41 文件 / 3.7k 行 | 仅 app/bootstrap 消费，无倒挂 | **保持**（app 装配层） |
| `app/src/{chat,tasks,ai,infrastructure,runtime}` | — | 编排 / 装配 / HTTP | 按架构边界本应留 app |

---

## 3. 高置信死码候选（需按 `code-deletion.md` CD01–CD06 逐项证伪）

| # | 候选 | 体量 | 证据 | 置信 |
|---|---|---|---|---|
| D1 | `app/src/cli/exports.ts` | 34 行 | 全仓无静态/动态/字符串引用；同目录各模块均被直接引用 | 高 |
| D2 | `app/src/commands/builtin/index.ts` | 168 行 / 102 导出 | 0 消费者；`layer-exceptions.json` 的 **BRL-001 已于 2026-11-30 过期**，计划即「二期按域拆分后移除」 | 高 |
| D3 | `app/src/wizard/WizardEngine.ts` | 571 行 | 全仓 0 引用；`ModuleDefinitions` 仅登记 `wizard` id + 初始化序，**无任何实现注册**（元数据空壳） | 高 |
| D4 | `app/src/ai/policy/index.ts` | 382 行 | 0 引用；failover 语义已被 `ai/modelRouter` 覆盖（`tasks/lro/failureRecovery.ts` 仅注释提及） | 高 |
| D5 | `app/src/tools/ToolExecutionOptimizer.ts` | 469 行 | 0 引用，无 CLI main 守卫 | 高 |
| D6 | `app/src/hooks/{core/HookRegistry 479, core/HookDependencyManager 482, core/HookExecutor 370, utils/HookDiagnosticService 499}` | ~1.8k 行 | 均 0 引用；现有钩子链走 `hooks/managers/ToolHookManager` | 中（需确认旧引擎已被取代） |
| D7 | `app/src/chat/services/{MessageProcessingService 461, MessageCompressionService 412, PerformanceOptimizationService 389}` | ~1.2k 行 | 0 引用 | 中（需确认非按名加载） |

**空目录（本地清理，git 不跟踪）**：`app/src/agent/managers`、`app/src/commands/builtin/chrome`、`app/src/commands/chrome`、`app/src/plugins/core`、`app/src/plugins/install`。

---

## 4. 明确**不是**死码的误报（不要删）

- `components/ui/toolUIs/**`（约 40 个 UI）：由 `ToolUIRegistry.ts` 以**字符串模块路径**注册（CD01 的"字符串注册"入口）；
- `commands/builtin/**` 各命令实现：由 `command-registry.ts` 的 `load: loadDefault('./x.js')` **惰性加载**；
- `tools/DependencyGraphScanner.ts`（`modules:scan` 脚本入口）、`tools/ModuleMigrationTool.ts`（`app/scripts/migrate-modules.ts`）、`tools/CompatibilityValidator.ts`（`require.main` 自执行入口）——均为独立 CLI 入口；
- 28 个 re-export shim（`tools/types/*` → `@openliri/infra/utils/toolContract/*` 等）：有 1–118 个消费者，属**有意兼容层**，批量内联收益低、风险高。

---

## 5. 分阶段方案（每阶段独立提交、可单独 revert）

| 阶段 | 内容 | 风险 | 验收 |
|---|---|---|---|
| P0 | 删 5 个空目录（本地）；删 D1 `cli/exports.ts`；删 D2 `commands/builtin/index.ts` 并移除 `layer-exceptions.json#BRL-001` | 低 | `typecheck` + `lint:arch` + `lint:refs` 全绿；无新增基线 |
| P1 | D3–D5（wizard / ai-policy / ToolExecutionOptimizer）：先摘导出与登记（`ModuleDefinitions` 的 wizard id 需同批判定），观察一个提交后再删实现 | 中 | ✅ 已执行（见 §10） |
| P2 | D6/D7：逐项确认旧钩子引擎/旧 chat 服务是否被字符串或按名加载；确认后同 P1 两步删除 | 中高 | ✅ 已执行（见 §11） |
| P3 | `knowledge` 下沉：先定义 `AIProviderPort`（embedding/modelRouter/aiService），再纯移动到 `packages/knowledge` | 高 | ✅ 已执行（见 §9） |

**提交纪律**：删除项在提交信息写明 CD01–CD06 核查结论（静态/动态/配置/构建变体/运行模式/回滚方式）；迁移项写明"纯移动、行为逐字不变"。

---

## 6. 不在本轮范围

- `tools` 拆包（安全耦合，另立专项）；
- `acp` 下沉（当前无倒挂）；
- 29 个 shim 的批量内联（收益低）；
- 228 个零入边候选中未经 CD 证伪的部分（只做报告，不批量删）。

---

## 7. 复现口径

```powershell
# 逐字节重复（应为 0 组）
app/src + packages/*/src 的 .ts/.tsx（>500B）SHA-256 分组

# 六域实现残留（应为 0）
Grep "class (MCPConnectionManager|MCPToolBridge|MCPServerManager|MCPMarketplace|MCPToolRegistry|MCPAuth|SkillRegistry|SkillLoader|SkillManager|PluginLifecycleManager|PluginHostSupervisor|PluginMarketplace)" app/src

# 零入边候选：TypeScript 模块解析（含相对/别名/动态 import），过滤测试/入口/commands
```

---

## 8. 实施记录：P0（2026-12-08）

**删除项与 CD01–CD06 核查**

| 项 | 静态 / 动态 / 字符串 | 构建变体 / 运行模式 | 处置 |
|---|---|---|---|
| `app/src/cli/exports.ts` | 全仓 0 引用（含 `import()` / `require()` / 字符串路径）；同目录 8 个模块各有直接消费者 | 不在启动面、不在任何 variant 入口 | 删除 |
| `app/src/commands/builtin/index.ts` | 0 引用；命令由 `command-registry.ts` 的 `loadDefault('./x.js')` 惰性加载 | 不在启动面 | 删除；同步移除 `scripts/layer-exceptions.json#BRL-001`（已于 2026-11-30 过期） |
| 5 个空目录 | git 不跟踪 | — | 本地删除（无提交内容） |

**文档同步**：`app/docs/DEVELOPMENT.md`、`app/docs/开发指南/add-tool-command-skill.md` 的命令注册指引改为 `builtin/command-registry.ts`。

**验证**：`typecheck`（含 `packages/workflow`）通过；`lint:arch` / `lint:refs` / `lint:doc-code` / `lint:state-ratchet` / `lint:logger-name` / `lint:startup-graph`（129 未增长）/ `lint:critical-modules` / `lint:orphan-gates` / `check:circular`（2117 文件无环）全绿。

---

## 9. 实施记录：P3 知识库下沉（2026-12-08）

**新包**：`packages/knowledge`（`@openliri/knowledge`），`src/knowledge/` 73 个文件 / ~21k 行；
`app/src/knowledge/__tests__/` 2 个文件迁至 `app/tests/knowledge/`（与全仓测试约定一致）。

**断 app 依赖（三层）**

1. **AI 契约下沉**：`AIModelType` / `AIMessageRole` / `AIMessage` / `AIResponse` / `AIRequestParams` /
   `AIService` / `ToolCall` / `RerankRequest` 等纯类型+枚举下沉到
   `packages/infra/src/utils/aiContract/`；app 的 `ai/models/types.ts` 与 `ai/providers/AIProvider.ts`
   **原样再导出** ⇒ 既有导入面与运行时身份不变，real `AIService` 实例结构性直接可用。
2. **运行时端口**：`packages/knowledge/src/knowledge/runtime.ts` 定义 `KnowledgeRuntimePort`
   （`modelRouter.resolve/resolveAsync`、`providerRegistry`、`globalEmbeddingManager`、
   `LLMPerformanceMonitor`、max_output 重试、`isInsufficientBalanceError`、`WorkerGuard`、
   模型定价 `getMaxOutputTokens`、SSE `broadcastEvent`）；未注册 **fail-closed 抛错**。
3. **装配**：app 组合根 `bootstrap/knowledgeRuntime.ts` 注入同一实现；
   生产在 `entrypoints/init.ts` 开头注册，测试由 `app/tests/setupKnowledgeRuntimePorts.ts` preload 覆盖。

**其余依赖改写**：`@modules/docs` → `@openliri/docs`（tsconfig 新增 `@openliri/docs*`）；
`@modules/knowledge` 内部引用 → 相对路径；`@modules/types/schedulerLifecycle` → `@shared/types/scheduler-lifecycle`；
工具契约 → `@openliri/infra/utils/toolContract/*`；`packages/tool-agent` / `tool-media` 的
`@modules/knowledge` → `@openliri/knowledge`。

**台账同步**：`modules-to-layers`（knowledge 描述）、`kernel-api-surface` 消费根、
`state-literal-baseline`（20 处）、`hardcode-gate-baseline`（3 处）、`invariant-registry` / `invariants.md`、
`lint-tool-schema` 扫描面、`lint-permission-single-source` 豁免路径、证据源 JSONL 后重新生成 registry、
`app/package.json#lint:packages` + `eslint.knowledge.config.js`、`bunfig.toml` preload。

**验证**：`typecheck` 全绿；knowledge 相关 **2117 pass / 1 skip / 0 fail**；
`lint:arch` / `lint:infra` / `lint:package-independence`（187→185 处，未增）/
`lint:state-ratchet` / `lint:invariants` / `lint:kernel-api` / `lint:startup-graph`（129 未增长）/
`lint:tool-schema`（77 工具全覆盖）/ `lint:permission-single-source` / `lint:fix-evidence` /
`lint:evidence-views-drift` / `check:circular` 全绿。

---

## 10. 实施记录：P1（D3–D5，2026-12-08）

**两步删除（CD05）**

1. **先摘入口**（`8091857ba`）：移除 `wizard` 的全部登记 —— `MODULE_DEFINITIONS`、
   `MODULE_INITIALIZATION_ORDER`、`LazyModuleStrategy`（含 `PURE_ACCOUNTING_ON_DEMAND_MODULES`），
   并修正两处计数断言（`moduleTiering.test.ts` 17→16、`DIContainerIntegration.test.ts` 71→70）；
   观察：`test:guarded` **15693 pass / 0 fail**。
2. **再删实现**：删除 `app/src/wizard/WizardEngine.ts`（571 行）、
   `app/src/ai/policy/index.ts`（382 行）、`app/src/tools/ToolExecutionOptimizer.ts`（469 行）
   与两个空目录；同步移除 `modules-to-layers` 的 `wizard` 键、state-literal 基线的
   `ai/policy/index.ts` 条目，并订正两处提及已删实现的注释。

**CD01–CD06 核查**：三者均为 0 静态/动态/字符串消费者（wizard 仅有元数据登记，无实现注册；
ai/policy 仅 1 处注释提及；optimizer 无引用且无 CLI main 守卫）；不属 `code-deletion.md` §2
关键模块白名单；删除落在独立提交，可按提交 revert。

---

## 11. 实施记录：P2（D6/D7，2026-12-16）

### 11.1 CD01–CD04 核查结论

| 核查项 | D6（旧钩子引擎） | D7（旧 chat 服务） |
|---|---|---|
| **CD01** 静态/动态/配置注册 | `app/src/hooks/{core,utils}` 旧文件已不存在（运行时钩子链 2026-12-10 下沉 `packages/hooks`；`app/src/hooks/index.ts` 仅 `export * from '@openliri/hooks'` + React hooks），无需再删 | 三文件（`MessageProcessingService.ts` 461 行 / `MessageCompressionService.ts` 412 行 / `PerformanceOptimizationService.ts` 389 行）全仓仅自身命中；无 `import`/`require`/`import()`/字符串路径/按名 `getInstance` 调用；`app/src/chat/index.ts` 与 `chat/services/__tests__` 均无导出或引用 |
| **CD02** 构建/插件/运行时发现 | 无 build variant / 插件入口引用 | `app/scripts/build-variant.ts` 无按名入口；无目录扫描/约定式加载；`chat/services` 无 barrel |
| **CD03** DI/反射/协议入口 | 无 | 无 DI 注册、无装饰器/反射、无 HTTP/IPC 路由引用；非安全/权限/会话恢复关键模块（CD07 不适用） |
| **CD04** 测试/变体/运行模式 | 相关 hooks 测试在 `packages/hooks` 覆盖 | `app/tests`、`app/src/**` 内联测试 0 引用；CLI/REPL/MCP/DAEMON/TEST 均不可达（零入口） |
| **CD05** 先摘入口再删实现 | 入口已先移除（已迁移） | 不存在任何入口（0 引用、0 注册）⇒ 摘入口步骤为空操作；直接删除实现 |
| **CD06** 独立提交 + 回滚 | 沿用迁移提交 | 独立提交；回滚 = `git revert <commit>` 或恢复以下 blob：`MessageProcessingService` `6ff6713cfc65…`、`MessageCompressionService` `b7b4c68fb395…`、`PerformanceOptimizationService` `07f0e86e30fb…` |

### 11.2 文档/台账同步

- `.trae/architecture/state-literal-baseline.json` 经 `lint:state-ratchet --update --reason` 下调（移出已删文件条目）；
- `.trae/rules/architecture-compliance.md` R01-004 例外行转为历史记录（已删除）；
- 本文件 §5 P2 标 ✅。

### 11.3 验证

- `typecheck` 通过；`lint:state-ratchet` 通过（基线已下调）；全量 `bun run ci` 通过（见提交记录）。
