// MIT License
// Copyright (c) 2026 190615273@qq.com

# app 残留 / 重复审计（第二轮）：拆包后的收口与再组织

- **状态**：✅ **已执行（2026-12-08）** —— R2-P1（死代码）、R2-P2（Python 适配器下沉）、R2-P3（workflow 独立包）均已落地；R2-P4 因 app 版本已删除而自然消解
- **前置**：第一轮 [app-residue-audit-and-cleanup.md](./app-residue-audit-and-cleanup.md) 已执行（P0/P1/P2，7 个提交；P3 被分层门禁否决）
- **目标**：在第一轮清理后的现状上，再回答：① app 内是否仍有**未迁移**实现；② 是否存在**重复**；③ 哪些可以**继续下沉/清理**。
- **审计口径**：静态扫描 + 逐字节/近似重复比对 + 消费者计数（不修改代码）

---

## 1. 审计方法与读数

| 检查 | 方法 | 读数 |
|---|---|---|
| 逐字节重复 | `app/src` + `packages/*/src` 全部 `.ts/.tsx`（>500B）SHA-256 分组 | **0 组** |
| 近似重复（实质实现） | 去掉注释/空行/import/barrel 行后做行集合 Jaccard，阈值 ≥0.45 且两侧 ≥40 行 | **0 对** |
| 同名文件 | app 与 packages 同 basename 且两侧 >1.5KB | 118 对，逐对抽查均为**不同实现**（见 §2.2） |
| 六域实现类残留 | 搜 `MCPConnectionManager/MCPToolBridge/MCPServerManager/MCPMarketplace/MCPToolRegistry/MCPAuth/SkillRegistry/SkillLoader/SkillManager/PluginLifecycleManager/PluginHostSupervisor/PluginMarketplace` | **0 命中** |
| 死代码（消费者为零） | 对候选符号全仓搜静态/动态 import 与 `new` 调用 | 见 §3 |

> **结论**：六个已拆包的域（office / media / channels / skills / mcp / plugins）在 app 内**没有第二套实现**；也**没有实质重复**。剩余问题集中在「少量未迁移的适配层」与「历史死代码」。

---

## 2. 仍未迁移 / 名义重复

### 2.1 唯一未迁移的实现：`PythonPluginAdapter`（✅ 已迁，2026-12-08）

- **新位置**：`packages/plugins/src/plugins/core/PythonPluginAdapter.ts`
- **迁移方式**：WorkerGuard/JsonRpcBridge 不搬（tool-media/OCR 仍在用），改为 `pythonWorkerPort.ts` 结构端口；app 侧 `pythonWorkerGuardFactory.ts` 注入真实实现；工具注册走 `pluginToolRuntimePort`；`buildTool/createToolResult/ToolParam` 改用 infra `toolContract`。
- **结果**：`lint:package-independence` 命中 188→187 处 / 79→78 文件（adapter 不再 import app）。

### 2.2 118 组同名文件：抽查结论（不是重复）

| 同名 | app | packages | 结论 |
|---|---|---|---|
| `RemoteSessionManager` | SSH / DirectConnect（312 行） | WebSocket sessions（260 行） | **同名不同实现**（两套远程形态）；可考虑改名，非重复 |
| `ToolResultBudget` | `tools/services`（3.4KB）与 `context/budget`（4.0KB） | service + query 各一份 | 三处语义不同；无字节重复 |
| `AnthropicProvider` / `OpenAIProvider` | 完整 Provider（17KB / 45KB） | `plugin-sdk` 内 2KB 桩 | 非重复（SDK 仅契约样例） |
| `monitor` | `app/src/monitor.ts`（2KB） | 20+ 通道各自 `monitor.ts` | 仅文件名碰撞 |
| `session` | ACP / CLI 命令 | `packages/workspaces` 的 worktree 命令 | 不同域 |
| `utils` / `config` / `types` / `index` | 大量 | 大量 | 通用名碰撞，非实现重复 |

> 建议：只对 **RemoteSessionManager** 这类"同名同概念、不同实现"做改名（低风险），其余不动。

### 2.3 刻意保留的兼容层（不建议现在删）

- `app/src/context/window/ContextWindowResolver.ts`：re-export infra + app 侧 `calibrateContextWindow`，仍有 ~9 处消费方；
- `app/src/context/services/ContextCacheService.ts`：向后兼容 re-export，24 处引用/5 文件；
- `app/src/bootstrap/StartupChainProfiler.ts`：启动链兼容层，BootPipeline 仍在用。

---

## 3. 死代码候选（需按 `code-deletion.md` CD01–CD06 先证后删）

| 候选 | 体量 | 消费者证据 | 建议 |
|---|---|---|---|
| `app/src/remote/**`（6 文件） | 1832 行 | 全仓无外部 import（仅目录内互相引用）；`new RemoteSessionManager` / `RemoteSessionManagerUI` 均 0；CLI/启动链无动态导入 | **优先删除**（先摘导出/入口 → 观察 → 删实现） |
| `app/src/ui/RemoteSessionManagerUI.ts` | 390 行 | 仅自身定义；无 `new` / `createRemoteSessionManagerUI` 调用 | 随 `remote/**` 一起删 |
| `app/src/agent/ToolCallBatch.ts` | 158 行 | 仅 `agent/index.ts` 桶导出；全仓无 `new ToolCallBatch` | 两步删除（先摘桶导出） |
| `app/packages/` 空目录 | 0 文件 | 第一轮已删文件，仅剩空目录；git 不跟踪 | 本地清理，无提交 |
| `app/docs/API.md` 的 `./src/remote` 示例 | 文本 | 仅文档 | 删除远程子系统后同步 |

> 删除前置：更新 `state-literal-baseline.json`（上述文件有登记）与相关文档；`lint:fix-evidence` 若引用需同步。

---

## 4. 可继续下沉的模块（本轮建议只做 1 个）

| 候选 | 体量 | 依赖现状 | 判定 |
|---|---|---|---|
| `app/src/modules/workflow` | 9 文件 / 1514 行 | 依赖 `@modules/tasks`（TaskRegistry/TaskDependencyService）、`@modules/session/types`（事件类型）、kernel/infra | **推荐**：通用引擎，可用既有 `WorkflowProviderPort` 思路，新建 `packages/workflow`（service/app 层待定）；需先把 tasks 依赖改为端口 |
| `app/src/knowledge` | 74 文件 / 19.4k 行 | 大量 `@modules/ai`（modelRouter / EmbeddingManager / AIService） | **暂缓**：需先有 AIProviderPort，且与 `packages/infra/memory` 的边界需重新划清 |
| `app/src/tools`（bash / 文件 / 搜索 / sidecar 等） | 205 文件 / 46.2k 行 | 与权限门、沙箱、审批强耦合 | **暂缓**：安全面改动成本高，另立专项 |
| `app/src/acp` | 41 文件 / 3.2k 行 | 仅 app/bootstrap 消费；`packages/service` 注释明确"不反向依赖 app" | 保持（当前无倒挂） |

> 本轮若只做一件事，建议 `workflow` 下沉；`knowledge`/`tools` 仅登记。

---

## 5. 分阶段实施

| 阶段 | 内容 | 风险 | 状态 |
|---|---|---|---|
| R2-P1 | 删除 `app/src/remote/**` + `RemoteSessionManagerUI` + `ToolCallBatch` | 中 | ✅ `62525e2c9` |
| R2-P2 | `PythonPluginAdapter` 端口化 → 迁 `packages/plugins` | 中高 | ✅ 随本轮提交 |
| R2-P3 | `packages/workflow`：先定义端口（tasks / session events），再纯移动 | 中高 | ✅ 已执行（2026-12-08，见 §10） |
| R2-P4 | （可选）`RemoteSessionManager` 改名消歧 | 低 | ✅ 自然消解：app 版本已随 P1 删除，仅剩 service 一份 |

**提交纪律**：每阶段独立提交；删除项提交信息写明 CD01–CD06 结论与回滚哈希；迁移项写明"纯移动、行为逐字不变"。

---

## 6. 验收与门禁

1. `bun run typecheck`、`bun run ci` 全绿；`bun run contract:golden` 六读数不退化；
2. `lint:package-independence` 违规数不增；不新增任何基线；
3. 删除后 `lint:state-ratchet` / `lint:fix-evidence` / `lint:tool-governance` 无幽灵条目；
4. 工具/模块数量对拍（`STATUS.md`、`SUPPORT-LEVELS.md`、`ModuleDefinitions`）。

---

## 7. 不在本轮范围

- `app/src/{chat,tasks,agent,ink,components,ui}`：app 编排与展示层，留在 app；
- `app/src/{bootstrap,entrypoints,infrastructure}`：装配/入口/HTTP；
- `app/src/ai/providers`：Provider 协议适配，当前无包化必要；
- `ContextWindowResolver` 等仍有消费者的兼容层；
- 118 组同名文件的批量改名（除 `RemoteSessionManager` 外的通用名碰撞）。

---

## 8. 决策（已裁定，2026-12-08）

1. **R2-P1**：✅ 执行 —— 死代码已删（`62525e2c9`）。
2. **R2-P2**：✅ 执行 —— `PythonPluginAdapter` 已端口化并迁包。
3. **R2-P3**：✅ 执行 —— `workflow` 已下沉为 `packages/workflow`（见 §10）。
4. **R2-P4**：✅ 自然消解 —— app 侧 `RemoteSessionManager` 已随 P1 删除，仅剩 `packages/service` 一份，无同名歧义。

---

## 9. 实施记录（2026-12-08）

**R2-P1（`62525e2c9`）**
- 删除 `app/src/remote/**`（6 文件 / 1832 行）、`ui/RemoteSessionManagerUI.ts`（390 行）、`agent/ToolCallBatch.ts`（158 行）；
- 删除依据：全仓无外部 import / 动态 import / `new`；`ToolCallItem` 唯一消费者 `packages/query` 改为结构类型 `PartitionableToolCall`（同时消除 query→app 反向依赖）；
- 台账：state-literal 基线、tool-execution-entrypoints、`app/docs/API.md` 同步；
- 验证：`typecheck` + `tests/query` + `tests/agent` + stateLiteralRatchet = **745 pass / 0 fail**。

**R2-P2（本轮提交）**
- `PythonPluginAdapter`（485 行）迁入 `packages/plugins/src/plugins/core/`；
- 新增 `pythonWorkerPort.ts`（结构端口：start/requestResult/destroy/isReady/getBridge）；
- app 新增 `plugins/pythonWorkerGuardFactory.ts` 注入真实 `WorkerGuard` + `JsonRpcBridge`（视觉链路/OCR/tool-media 继续复用，不搬家）；
- 工具注册改走 `resolvePluginToolRuntimeProvider().getToolRegistry()`；`buildTool/createToolResult/ToolParam` 改用 `@openliri/infra/utils/toolContract/*`；
- 台账：evidence T25-08-P2-* 三条 code 路径、state-literal 基线同步；
- 验证：`typecheck` 通过；`tests/plugins` **137 pass / 0 fail**；`lint:infra`（R1–R44）、`lint:arch`、`lint:fix-evidence`、`check:circular`、`lint:package-independence` 全绿（命中 188→187 / 79→78）。

**R2-P3（2026-12-08，workflow 下沉）**
- 新包：`packages/workflow`（`@openliri/workflow`），`src/workflow/` 9 文件 / 1514 行；**纯移动**，Provider 契约与事件形状逐字不变；
- 断 app 依赖：
  - `@modules/tasks`（`TaskDependencyService`/`TaskRegistry`）→ 复用既有图内核 `projectTaskGraph(...).topologicalOrder('task')` 判成环；`SYSTEM_GRAPH_CYCLE` / `SYSTEM_GRAPH_SELF_LOOP` 统一映射 `WORKFLOW_DEPENDENCY_CYCLE`（错误码/文案不变）；新增互环 + 自环 2 个回归用例；
  - `@modules/session/types/{events,eventPayloads}` → `@openliri/service/session/types/*`（该别名本就指向 service 包）。
- app 侧：7 处 `@modules/workflow` → `@openliri/workflow`（含 `domainSnapshotOps` 1 处动态导入）；9 个测试文件改导入；
- tsconfig：移除 `@modules/workflow*` 别名与**失效的** `@modules/remote*` 别名（第二轮已删目录）；新增 `@openliri/workflow*` 与 `include`；
- 台账同步：`modules-to-layers.json`（新增 `workflow` 条目、`core/systemgraph` 描述）、`kernel-api-surface.ts` 消费根、`state-literal-baseline.json`、`stateMachineCatalog.ts`、`ModuleDefinitions`（依赖去掉 `tasks`）、`lint:packages` + `eslint.workflow.config.js`；证据台账改**源**（`archive/evidence-detail.jsonl`）后跑 `gen-evidence-views.ts` 重新生成 registry（不手改生成物）；
- 验证：`typecheck` 全绿；workflow/doc/workspace 相关 **150 pass / 0 fail**；`lint:arch` / `lint:infra` / `lint:package-independence`（维持 187 处 / 78 文件）/ `lint:state-ratchet` / `lint:fix-evidence` / `check:circular` / `lint:kernel-api` / `lint:startup-graph`（129 未增长）/ `lint:critical-modules` / `lint:invariants` 全绿；`bun run ci` 全绿。
