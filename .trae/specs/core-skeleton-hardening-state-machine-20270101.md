# 核心骨架硬化 3/3：状态机默认化与门禁扩展（0.5.0 最小切片，2027-01-01）

- 状态：✅ **已实施并收口（2027-01-02，SM-0…SM-5 + P1 + P2 批次 1/2；执行记录见 §7–§10）** —— `to-migrate` 清零，目录 57 台 + 边界 9 台
- 来源审计：[核心骨架逃逸清单 v0](core-skeleton-escape-audit-20270101.md) §1
- 目标窗口：0.5.0 前完成 P0（门禁扩面 + 关键域迁移 + 存量清理基线）；全量状态域迁移可分批

---

## 1. 现状与问题（证据）

| ID | 证据 | 风险 |
|---|---|---|
| SM-01 | `architecture-compliance.md` R09-006 硬门禁只识别 `export enum *Status/*State` 与 `*_STATUSES/*_STATUSES` const/Set；`type *State/*Status` 联合与内联字面量不在门禁范围（规则自述 150+ 处） | 新有状态域可合法手写状态、无转移表/无注册 |
| SM-02 | `stateMachineCatalog.ts` 约 31 条目；`scripts/state-machine-allowlist.json` 46 条豁免；`state-literal-baseline.json` 51 文件 / 59 valueOwner | 存量债务可持续存在；新代码沿基线扩散 |
| SM-03 | R09 自述 Task/Connection 域待专项迁移；`StateMachineRegistry` 生产注册仅见 AppLifecycle、BackgroundTask、Task 等少量 | 大量业务状态无法统一观测/对账/恢复 |
| SM-04 | Catalog 中 `source-read` 条目仅人工阅读/条目存在断言，无机器状态值/转换校验 | 目录与源码漂移难自动发现 |
| SM-05 | 导出状态/状态类型声明扫描约 206 条 / 187 个文件（含 UI 展示态） | 需要分类：哪些是真有状态域，哪些是派生展示态；不分类会造成误伤或继续漏报 |

---

## 2. 目标与非目标

### 目标

- G1：**新代码默认走状态机**：新增/修改的有状态运行时域必须显式选择
  - 使用 `state/engine/StateMachine` + 登记 `stateMachineCatalog` + 迁移转移表/转移函数；或
  - 证明为非状态机（如纯 UI 展示派生）并登记 `state-machine-allowlist`。
- G2：**R09-006 门禁扩面**：把 exported `type *State/*Status = literal union` 纳入登记/豁免门禁；对未登记新增声明 fail-closed；存量通过 catalog/allowlist 分类收口，不强制一次性全改。
- G3：**关键域迁移**：优先完成 R09 已点名的 Task/Connection 等运行态域，确保注册、统一转移、快照/对账/审计证据。
- G4：**存量基线下降**：`state-literal-baseline.json` 与 allowlist 只减不增；新增状态字面量必须登记 owner/理由；`state-literal-ratchet` 作为 CI 阻断。
- G5：**负向证明**：新增未登记状态机/状态字面量/手写状态判断必须被门禁拦下，而不是只出 warning。

### 非目标

- 不要求所有 UI 展示枚举/组件局部 UI 状态都改造成后端状态机（可显式豁免，但必须分类）；
- 不为了统一而重写 `ReActLoop`/`ChatManager` 等既有复杂运行态（先新代码/关键域）；
- 不新建第二套状态机框架；复用既有 `StateMachine`、`StateMachineRegistry`、`stateMachineCatalog` 与治理 spec。

---

## 3. 目标契约（最小）

```text
有状态域（连接/任务/后台进程/会话生命周期/工作流/审批…）
   ├─ 必须：StateMachine 实例 + 转移表/转移函数（单一事实源）
   ├─ 必须：stateMachineCatalog 登记（owner / persistence / terminalStates / reconcile / audit）
   ├─ 必须：StateMachineRegistry 注册（运行时可见；持久态支持快照/重启恢复）
   └─ 允许：非状态机展示/派生状态 → state-machine-allowlist（reason）

门禁：
  R09-006（扩展）：新增/未登记 enum/union/Set 状态声明 ⇒ error（除非 catalog/allowlist）
  state-literal-ratchet：新增未报备状态字面量 ⇒ error；基线只降不升
  新增有状态域测试：转移合法性/非法迁移 fail-fast/恢复/观测
```

---

## 4. 实施任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| **SM-0 分类盘点** | 对 R09-006 可覆盖声明与 `type *State/*Status` 联合/内联字面量做全量分类：`catalog` / `allowlist`（UI 派生/非状态域，带 reason）/ `to-migrate`（真正运行态域）；标注 owner、持久化/终态/审计需求 | 187 文件清单有归属；`to-migrate` 有优先级；无未分类 |
| **SM-1 扩展 R09-006 门禁** | `scripts/lint-architecture.ts`（或独立状态机门禁）增加识别 exported `type *Status/*State = 'a' \| 'b'` 与必要形态；新声明必须登记到 catalog 或 allowlist；读取失败 fail-closed；负向样例自证；保留已有 150+ 存量迁移策略（先分类/配额，不误伤） | 负向测试：新增未登记 union/enum/Set 必红；现有存量按分类/白名单通过；CI 阻断 |
| **SM-2 关键域迁移（Task/Connection 等）** | 按 R09 待迁移清单，将运行时状态域接入 `StateMachine` + catalog + `StateMachineRegistry`；补转移函数、非法迁移 fail-fast、状态持久化/恢复（必要时 reconcile/audit 证据） | Task/Connection 及相关域不再手写布尔/字符串状态；`GET /v1/state/all` 可见；重启恢复测试 |
| **SM-3 基线/豁免燃烧** | 对 `state-machine-allowlist.json`（46 条）和 `state-literal-baseline.json`（51 文件/59 valueOwner）逐项去重/迁移/缩减；设定“只减不增” ratchet；禁止把新违规加入基线 | 基线与 allowlist 数量下降；ratchet 负向测试：新增超基线必红 |
| **SM-4 规则与验证同步** | 更新 `architecture-compliance.md` R09 条目/说明：type union 已纳入门禁、存量分类与目标；更新 `state-machine-governance.md` 关联状态；必要时补不变量/测试 | `lint:arch`、状态机治理测试、负向样例通过；文档无漂移 |
| **SM-5 新代码默认化** | 为未来新状态域提供模板/checklist（StateMachine + catalog + registry + tests）；review 模板中增加“是否新增状态/是否登记”检查；对 warning/error 级别做提升 | 新提 PR 模板与门禁生效；后续新增状态无未登记逃逸 |

---

## 5. 测试与验收矩阵

- 负向门禁：新增 `export enum XStatus` / `export type XState = ...` / `X_STATUSES as const` 未登记 ⇒ 失败；新增状态字面量超基线 ⇒ 失败；
- 分类正确性：UI 派生/非状态域 allowlist 有 reason；真正运行态域进入 catalog 且非仅 `source-read`；
- 关键域：Task/Connection 状态机注册、合法/非法迁移、终态不可逆/恢复、`/v1/state/all` 可见；
- 基线：`state-machine-allowlist` 与 `state-literal-baseline` 不增长；ratchet 自证；
- 回归：`lint:arch`、`tests/state/stateMachineCatalog.test.ts`、状态机治理测试、typecheck；已有运行态行为不回归；
- 与 XLA：不把状态机验证工具并入运行时；必要时 golden specimen 覆盖状态恢复。

---

## 6. 风险、回滚与开放问题

- **误伤风险**：类型联合/内联字面量数量大且含 UI 展示态；必须先 SM-0 分类，门禁从“新增 fail-closed + 存量分类白名单”开始，禁止一次性全量改。
- **迁移风险**：Task/Connection 涉及并发取消/恢复；按域独立迁移、保留现有测试并补 fail-fast 负向测试，可回滚。
- **开放问题**：
  1. 本轮 0.5.0 是否只迁移 Task/Connection 与审批/后台任务，还是把会话生命周期/工作流状态也纳入？建议先前者，后者排后续里程碑；
  2. `state-literal-baseline.json` 的 `valueOwners` 如何与实际 owner 对齐、谁负责逐项清账，需要在 SM-0 明确；
  3. 是否把 `state-machine-allowlist` 的 46 条逐项转 catalog（真正状态域）或删除（非状态域），并设到期时间；建议与 0.5.0 同期完成分类，清理放后续 ratchet。

---

## 7. 实施记录（2027-01-02，SM-0…SM-5）

| 任务 | 结果 | 证据/产物 |
|---|---|---|
| **SM-0 分类盘点** | ✅ 存量 142 条导出 `type *Status/*State = 字面量联合`（app/src + packages/*/src + client/src，排除测试）全部归属：`ui-display` 13 · `frontend-mirror` 25 · `protocol-contract` 12 · `domain-local` 53 · `to-migrate` 39（P1 6 / P2 33，到期 2027-06-30）；另 46 条既有 enum/const 豁免保持 | `scripts/state-machine-allowlist.json`（`kind/category/owner/reason`）、`scripts/state-machine-allowlist-core.ts`、`.trae/architecture/state-machine-allowlist-baseline.json`（上限 188 / type-union 142 / to-migrate 39） |
| **SM-1 扩展 R09-006 门禁** | ✅ 新增识别 `export type *Status/*State = 'a' \| 'b'`（≥2 个纯字符串字面量、`stripComments` 后匹配）；扫描面加入 `client/src/**`（仅 app 扫描根执行一次）；读取失败/目录缺失/清单缺失保持 fail-closed；负向自证 6 例（含 app/client 未登记联合、已登记正向、非字面量不误报） | `scripts/lint-architecture.ts#checkStateMachineRegistration`、`app/tests/gates/architectureRuleSelfProof.test.ts` |
| **SM-2 关键域迁移** | ✅（部分）Task/AppState/BackgroundTask 已在前序落地；本轮 **Connection 域**：后端 `BridgeStateStore.bridgeState` 改由 `StateMachine<BridgeState>` 驱动（`BRIDGE_STATE_TRANSITIONS`，`bridge:connection` 注册 Registry，`/v1/state/all` 可见）；`PollManager`/`HeartbeatManager` 4 处直接写点收敛到 `setBridgeState`；前端 `connectionMonitor` 补登记目录（跨进程不注册后端 Registry，note 说明）。测试：规则表自洽/Registry 同步/目录锚点 | `packages/service/src/bridge/state/BridgeStateStore.ts`、`PollManager.ts`、`HeartbeatManager.ts`、`stateMachineCatalog.ts`（22→24 台）、`app/tests/state/connectionStateMachines.test.ts` |
| **SM-3 基线/豁免燃烧** | ✅（机制）豁免清单棘轮上限落地（只减不增；`to-migrate` 到期即红，负向自证）；状态字面量基线因新增机器词汇按 Register-or-Fail 以 `--reason` 重生成并清理 17 个幽灵文件对。⚠️ 存量迁移未清零：`to-migrate` 39 条待后续按 P1/P2 迁移（本表"尚未实施"项） | `evaluateAllowlistRatchet` 守卫测试、`state-literal-baseline.json` 重生成（reason 记录） |
| **SM-4 规则与验证同步** | ✅ `architecture-compliance.md` R09-001/006 条文更新（type union 已纳入、存量分类/目标、门禁产物路径、新域清单指针）；`state-machine-governance.md` §12/§21 同步；本 spec 状态更新 | 规则文档 + 治理总纲 |
| **SM-5 新代码默认化** | ✅ 新增 [状态机新域清单](../docs/state-machine-new-domain-checklist.md)（状态机轨/豁免轨默认选择、实现检查表、门禁命令）；PR 模板新增 State Machine Checklist；R09-001 指向清单 | `.trae/docs/state-machine-new-domain-checklist.md`、`.github/pull_request_template.md` |

**验证（实跑）**：`cd app && bun run lint:arch` → 错误 0 / 警告 0；`bun run lint:state-ratchet` → ✅ 无未报备新增；`bun test tests/state tests/gates/architectureRuleSelfProof.test.ts` → 全绿（见最终汇报读数）；`bun run scripts/state-governance-report.ts`（目录 24 台 + 边界 9 台）。

**尚未实施（如实）**：

- `to-migrate` 39 条（P1：`MCPClientState` / `ChannelSessionStatus` / `VoiceSessionState` / `BackgroundTaskStatus` / `CapabilityPackState` / `StageStatus`；其余 33 条 P2）仍以 allowlist 豁免待迁移，到期 2027-06-30；
- 内联字符串状态（`'idle' | 'running'` 直接写在字段/参数上）仍不在 R09-006 门禁面（由 `state-literal-ratchet` 增量棘轮覆盖）；SM-04 未做（`source-read` 条目仍为人工取证，类型联合条目因无运行时锚点仍标 `source-read`）；
- 其余核心骨架（配置/环境变量 CFG、日志/可观测/路径/双轨）见各自 spec，不在本文件范围。

---

## 8. P1 `to-migrate` 批次执行记录（2027-01-02，第二批）

> 目标：把 SM-0 中 6 条 P1 `to-migrate` 全部收口（迁移到统一引擎或证明为派生词汇）。

| 域 | 处置 | 证据 |
|---|---|---|
| `CapabilityPackState`（`app/src/tools/packs/types.ts`） | ✅ 迁移：`CAPABILITY_PACK_TRANSITIONS` 4 态转移表；`CapabilityPackRegistry` 的 `states` Map 改为 `StateMachine`（id=`capabilityPack:<instance>:<packId>`，注册 Registry）；`restorePersistedStates`/load 失败回退均经转移表 | 目录 `capabilityPack`（persistence=json-file, reconcile/reconcile evidence 真实）；测试 `app/tests/state/capabilityPackStateMachine.test.ts` + 既有能力包生命周期/持久化测试 |
| `ChannelSessionStatus` | ✅ 迁移：`CHANNEL_SESSION_TRANSITIONS`；每会话一台 `StateMachine`（id=`channel:session:<sessionId>`），`touch/setStatus/close/cleanIdle` 状态写入收敛；`closed` 终态 fail-fast；会话回收注销机器 | 目录 `channelSession`；测试 `app/tests/state/channelSessionStateMachine.test.ts` + `ChannelSessionManager.test.ts` |
| `VoiceSessionState` | ✅ 迁移：`VOICE_SESSION_TRANSITIONS`；`VoiceSession._state` 改为 `StateMachine`（id=`voice:session:<connectionId>`），`VoiceEventBus` 保留为通知镜像；清理时注销机器 | 目录 `voiceSession`；测试 `app/tests/state/voiceSessionStateMachine.test.ts` + 既有 VoiceSession/VoiceEventBus 测试 |
| `MCPClientState` | ✅ 迁移：`MCP_TRANSPORT_TRANSITIONS`（7 态）；`MCPTransport._state` 与 `connected` 布尔字段改为状态机派生（子类 `this.connected = true/false` 经受控 setter 走转移表；id=`mcp:transport:<n>`） | 目录 `mcpTransport`；测试 `app/tests/state/mcpClientStateMachine.test.ts` + 既有 MCP 回归 |
| `StageStatus` | ✅ 迁移：词汇抽到轻量 `app/src/tasks/stageStatus.ts`（`STAGE_STATUS_TRANSITIONS`，`completed` 终态）；`StageOrchestrator` 每阶段一台 `StateMachine`（id=`stage:<instance>:<stageId>`，注册 Registry），全部 `.status =` 写点收敛到 `transitionStage` | 目录 `stage`（persistence=json-file, reconcile=`fromCheckpoint`）；测试 `app/tests/state/stageStatusStateMachine.test.ts` + 既有阶段编排测试 |
| `BackgroundTaskStatus` | ✅ 证明为**非状态机**：真实运行态由 `TaskStateMachine`（`TaskStatus` 7 态）治理，`BackgroundTaskStatus` 仅为旧 `BackgroundTaskManager` 兼容展示词汇（`BackgroundAgentTask` / `mapTaskStatusToBg` 单向映射）⇒ allowlist 改 `category: derived-vocabulary`（owner tasks），不迁移 | `scripts/state-machine-allowlist.json` 对应条目 reason；`packages/tasks/src/tasks/BackgroundAgentTask.ts#mapStatus/mapToBgStatus` |

**收口读数（实跑）**：目录 **24 → 29 台**（+ capabilityPack / channelSession / voiceSession / mcpTransport / stage）+ 边界 9 台；豁免清单 **188 → 181 条**（`to-migrate` 39 → **33**，P1 **6 → 0** / P2 33；`derived-vocabulary` 1；`legacy-enum-const` 46→44）；棘轮基线同步下调 `.trae/architecture/state-machine-allowlist-baseline.json`（181 / type-union 137 / to-migrate 33）；新增机器词汇经 `--reason` 重生成状态字面量基线（64 值 / 3042 文件对 / 幽灵值 0 / 幽灵文件 0）。

**验证**：`cd app && bun run lint:arch` 错误 0；`bun run lint:state-ratchet` ✅；`bun run scripts/state-governance-report.ts --check` ✅（29 台 + 边界 9 台，持久化 16/16 有对账，审计 28/28）；`bun test tests/state ...`（状态机相关 34 文件 307 pass）；`@openliri/service` / `@openliri/infra` / `@openliri/channels` / `@openliri/mcp` typecheck 通过；改动文件 ESLint 0 error。

**剩余**：P2 `to-migrate` 33 条仍按 `scripts/state-machine-allowlist.json` 登记（到期 2027-06-30，到期守卫会红），按批继续迁移；SM-04 人工取证机检未做。

---

## 9. P2 批次 1 执行记录（2027-01-02，第三批）

| 项 | 处置 | 证据/产物 |
|---|---|---|
| `DshRuntimeStatus`（`packages/dsh-compat/.../runtimeSupervisor.ts`） | 迁移：`DSH_RUNTIME_TRANSITIONS`；`DshRuntimeSupervisor.status` 改 `StateMachine`（id=`dsh:runtime:<n>`，Registry） | 目录 `dshRuntime`；`app/tests/state/p2Batch1StateMachines.test.ts` + 包内 `runtimeSupervisor.test.ts`（5 pass） |
| `PollState` / `HeartbeatState`（`packages/service/src/bridge/managers/`） | 迁移：各自转移表 + `StateMachine`（`bridge:poll:<n>` / `bridge:heartbeat:<n>`）+ 受控 state getter/setter | 目录 `bridgePoll` / `bridgeHeartbeat`；测试同上 + 既有 bridge/heartbeat 测试 |
| `WebSocketState`（`packages/service/src/bridge/websocket/WebSocketClient.ts`） | 迁移：`WEBSOCKET_STATE_TRANSITIONS` + `StateMachine`（`bridge:websocket:<n>`） | 目录 `bridgeWebSocket`；测试同上 |
| `WakeWordEngineStatus` | 迁移：`WAKE_WORD_ENGINE_TRANSITIONS` + `StateMachine`（`voice:wakeWord:<n>`）；处理中可 destroy | 目录 `wakeWordEngine`；测试同上 + 既有 wakeWord 测试 |
| `AudioPlayerState` | 迁移：`AUDIO_PLAYER_TRANSITIONS` + `StateMachine`（`voice:audioPlayer:<n>`）；setState 经转移表后回调 | 目录 `audioPlayer`；测试同上 + 既有 audio 测试 |
| `SchedulerState`（`packages/knowledge/.../KnowledgeCompileScheduler.ts`） | 迁移：`KNOWLEDGE_SCHEDULER_TRANSITIONS` + `StateMachine`（`knowledge:scheduler:<n>`） | 目录 `knowledgeScheduler`；测试同上 + 既有 scheduler 测试 |
| `WorkItemStatus`（`app/src/tasks/phases.ts`）· `DshCompatRuntimeState`（`app/src/runtime/dshCompatRuntime.ts`） | 证明非状态机：前者是 `PDCA_TO_WORKITEM` 从 `PdcaPhase` 派生的只读映射；后者由 `getDshCompatPanelStatus` 从模块句柄/环境开关实时派生 ⇒ 改 `category: derived-vocabulary` | allowlist 条目 reason（含证据锚点） |
| 工作区 `ProjectStatus` / `TaskStatus` / `WorkItemStatus`（`app/src/workspace/types.ts`） | 证明非状态机：持久化数据模型实体状态字段（`ProjectStore`/`WorkItemStore` 通用 CRUD 写入，无集中转移表/引擎）⇒ 改 `category: protocol-contract` | allowlist 条目 reason（含证据锚点） |

**收口读数（实跑）**：目录 **29 → 36 台**（+7）+ 边界 9 台；豁免清单 **181 → 174 条**（`to-migrate` 33 → **21**，全部 P2；`derived-vocabulary` 3；`protocol-contract` 15；type-union 137→130；legacy 44）；棘轮基线 `.trae/architecture/state-machine-allowlist-baseline.json` 同步下调（174 / 130 / 21）；状态字面量基线 `--reason` 重生成（69 值 / 3063 文件对 / 幽灵 0）。

**验证**：`cd app && bun run lint:arch` 错误 0；`lint:state-ratchet` ✅；`state-governance-report --check` ✅（36 台 + 边界 9 台，持久化 16/16 对账，审计 35/35）；`bun test tests/state` 238 pass（26 文件）；相关域回归测试通过；dsh-compat `runtimeSupervisor.test.ts` 5 pass。

**剩余**：P2 `to-migrate` 21 条（EmbeddingCircuitState、LlamaServerStatus、SettlementOutbox DeliveryState、WorkbenchExtensionState、PersistentTaskQueue QueueStatus、ticketAssignment AssignmentState/ReportState、DevicePairingStatus、wechat CliState、Governance ToolExecutionStatus、ApprovalStatus/ExecApprovalStatus、SandboxStatus、IncidentStatus、knowledge TaskQueue TaskStatus、OfficeEditSessionStatus、TeammateStatus、AgentRunStatus/PersistedRunStatus、OfficeCliInstallState×2），到期 2027-06-30。

---

## 10. P2 批次 2 执行记录（2027-01-02，第四批 · `to-migrate` 收口）

> 目标：把剩余 21 条 P2 `to-migrate` 全部收口。

- **目录新增 21 台**（36→57 台 + 边界 9 台），全部带导出转移规则表（`verifyRef` objectKeys 锚点，R09-008 动态校验）：
  `embeddingCircuit` · `llamaServer` · `settlementOutbox` · `workbenchExtension` · `persistentTaskQueue` · `ticketAssignment` · `ticketReport` · `devicePairing` · `wechatCli` · `governanceToolExecution` · `approvalWorkflow` · `execApproval` · `enterpriseSandbox` · `incident` · `knowledgeTaskQueue` · `officeEditSession` · `teammate` · `agentRun` · `agentRunPersisted` · `officeCliInstall` · `officeCliInstallDoc`。
- **引擎实例迁移**：`WorkbenchExtensionHost` 每扩展一台 `StateMachine<WorkbenchExtensionState>`（`workbenchExtension:<instance>:<id>`，unload 注销）；`WeixinCliManager` `_state` 改 `StateMachine<CliState>`（`wechat:cli:<n>`）。
- **规则表收敛**：`AgentRunLedger.canTransition` 改为读取导出的 `AGENT_RUN_TRANSITIONS`（单一转移事实源）；SQLite 行状态机（settlementOutbox / ticketAssignment / ticketReport / agentRunPersisted）导出规则表并登记 reconcile 证据与终态；其余进程内手写机导出规则表 + note 标明写点。
- **测试**：`app/tests/state/p2Batch2StateMachines.test.ts`（21 组规则+目录断言 + CLI/Workbench 运行时注册）；既有 13 个受影响域测试文件 90 pass；`bun test tests/state` 286 pass / 0 fail。
- **收口读数**：豁免清单 **174 → 153 条**；`to-migrate` **21 → 0**（type-union 130→109；derived-vocabulary 3；protocol-contract 15；legacy-enum 44；domain-local 53；frontend-mirror 25；ui-display 13）；棘轮基线 153/109/0；状态字面量基线 `--reason` 重生成（92 值 / 3303 文件对 / 幽灵 0）；目录 57 台 + 边界 9 台，持久化 20/20 对账，审计 56/56。
- **验证**：`cd app && bun run lint:arch` 错误 0；`lint:state-ratchet` ✅；`state-governance-report --check` ✅；`lint:doc-code` ✅；相关包 typecheck 0；改动文件 ESLint 0 error（保留既有 warning）。

**结论**：`SM-0…SM-5` 与两批 `to-migrate` 迁移全部完成；内联字面量仍由 `state-literal-ratchet` 增量覆盖；仍需持续维护的是新域登记纪律（见新域清单 + PR 模板）与 SM-04 人工取证机的长期演进。

---

## 11. SM-04 source-read 机器核对收口（2027-01-02，#2954）

- 新增 `scripts/lib/state-source-read.ts`：对 `verification:'source-read'` 条目逐个校验状态值在 `sourceFile` 中以带引号字面量出现，源文件缺失同样报漂移。
- `state-governance-report --check` 增加指标「source-read 字面量核对：12 台，漂移 0 处」；出现漂移时 fail-closed 退出 1。
- `app/tests/state/stateMachineCatalog.test.ts` 新增真实仓库机器核对用例 + 负向自证（篡改状态值、源文件缺失均失败）：**11 pass / 0 fail**（516 expects）。
- 边界：machine check 覆盖「目录状态值 ↔ 源码字面量」漂移；转移逻辑/语义仍需人工复核，准入风险已显著低于仅“条目存在”断言。

---

## 12. 豁免清单 owner / 到期收口（2027-01-02，#2953）

- `scripts/state-machine-allowlist.json` 全部 153 条豁免补齐 `owner`（按文件所属包/模块推导）与 `expiresOn=2027-06-30`（复核到期日）。
- `scripts/state-machine-allowlist-core.ts` 的 `evaluateAllowlistRatchet` 要求每条豁免都有 owner 与合法 expiresOn，到期未续期/未迁移即阻断；新增缺 owner、非 to-migrate 到期负向测试。
- 收口读数：豁免 188 → **181 → 174 → 153**，`to-migrate` 39 → **0**，type-union 137 → **109**；棘轮基线 153/109/0；状态字面量基线 92 值 / 3299 文件对 / 幽灵 0。
- 验证：`app/tests/state/stateMachineRegistrationGate.test.ts` + `stateMachineCatalog.test.ts` 19 pass / 0 fail（1774 expects）；`state-governance-report --check` ✅；`typecheck:scripts` / `lint:scripts` ✅。
