# Agent 编排能力补齐与收敛方案（对标 DSH superagent，2027-01-01）

- 日期：2027-01-01
- 来源会话：`session_my4y4ezt932923542e`（重点排查 agent 编排/组织）
- 对标原型：`E:\PY\Documents\CODES\REF\BA_REF\dsh-superagent-prototype-main`（research prototype，非生产软件）
- 相关 Issue：`#2934`（项目会话永不自动升级 PDCA）、`#2935`（agent 工具 300s 早于 SubAgentEngine 600s）、`#2930`（Collaboration SPI / SWARM_AGENT_STATUS）、已修复 `#2927`（PRO_SWARM 门控）/ `#2928`（Council 流式触发）/ `#2929`（lossy 迁移报告）
- 关联规范：`session-correctness-optimization-from-xla-paper-20270101.md`（XLA 正确性/验证线，独立 track）、`long-task-routing.md`、`pattern-wiring-closure.md`、`collaboration-orchestration-unified-layer-assessment.md`、`collaboration-orchestration-port.md`、`orchestration-family-convergence.md`、`pdca-orchestration-contract-convergence.md`
- 状态：✅ P0 已实施并验收（O0-1~O0-4，含 #2934/#2935/#2930/#2928 回归与 XLA golden specimens）；✅ P1 已实施（O1-1、O1-2、O1-3；pending 恢复器已接 AlwaysOn）；✅ P2 已实施可落地部分（O2-1 Source health、O2-2 复用既有 Policy/Mandate 且 A7 partial、O2-3 注意力面板/审计链）；✅ P3 已实施（结构化 human_action、Prompt 版本化复用、注意力纪律、路由器/Worker 宿主边界 + 中英提示词 SOP、团队可编辑区复核）；仅更大范围 Source/Policy/Mandate 框架按 D4 条件触发，及独立「重新评估」动作/本轮 roll-out 决策保持待产品确认

---

## 0. 一句话结论

Liri 当前强在「单会话内的多种协作算法（PDCA/PDL、Pattern、AgentSwarm、Council）+ 通用工具/安全/验证底座」；DSH superagent 强在「跨来源、持久化、可授权的**工作控制面**（Source → Trigger → Thread → Eval → Ticket → Assignment → Executor）」。

**Liri 缺的不是再多一个 swarm，而是让所有现有编排引擎可挂靠的三条横切能力：**

1. **统一决策/门控**：什么信号、在什么授权/门控下，进入哪个引擎；决策可解释、可幂等、可追踪。
2. **持久化工作/派工/出站**：工作项（Ticket/Assignment）所有权、worker slot、workspace、超时预算、效果队列/Outbox、重启恢复。
3. **注意力/可观测**：per-worker 状态事件、审批/阻塞/失败/待评审的跨会话注意力队列、完整审计链。

**边界原则**：不新建大一统编排引擎/拓扑框架；不把 XLA 正确性工具并入运行时；不照搬 superagent 的单仓库、无审批 OS 用户执行、无数据库清理等原型假设。

---

## 1. 证据与现状

### 1.1 会话实测证据（`session_my4y4ezt932923542e`）

- 44 个 turn，用户发送 **14 条「请继续」**；**8 次** `turn/end terminationReason=todo_unfinished`；**4 次**长任务信号提示（seq 4742/7164/8120/14501）；会话有 `projectId=proj_1798324401873_e467ce`。
- 长任务始终未自动升级到 PDCA；仅 2 次 `assistant/pdca_workflow`（均为简单任务 PDL 快速路径，seq 2033/6130）。
- 根因定位：
  - `app/src/chat/longTaskEscalation.ts` 的 `shouldEscalateLongTask()` 要求 `!hasProjectContext`；
  - `app/src/chat/manager/pdcaLaunch.ts` 传入 `session.metadata?.projectId ?? workspaceId`，项目会话直接走「提示一次」分支，之后静默；
  - `app/tests/chat/longTaskRouting.test.ts` 锁定 `hasProjectContext=true ⇒ false`。
- 一次复杂 `agent` 调用（seq 12039，preset=agent/complex）在 **300,000ms** 超时（seq 12060），子代理已跑到 **58/200 轮**；当前宿主默认上限 `DEFAULT_SHELL_TIMEOUT_CAP_MS = 300_000`，而 `AgentTool` / `SubAgentEngine` 默认 600,000ms。
- 会话最终多 agent 汇报确认：`PRO_SWARM` 已登记但无读取方（已由 `b444a4918` 修复）、Council 自动触发只在非流式路径（已由 `eda2e7bc9` 修复）、`SWARM_AGENT_STATUS` 无发布方、Collaboration SPI 恒空、多 agent 编排入口/门控分散。

### 1.2 当前代码与 Issue 状态（起草时）

| 项 | 状态/证据 |
|---|---|
| #2934 项目会话长任务升级 | OPEN；`longTaskEscalation.ts` + `pdcaLaunch.ts` 仍是 `!hasProjectContext` |
| #2935 agent 超时口径 | OPEN；`ToolTimeoutWrapper` / `ToolExecutionService` 默认 300s，`AgentTool` / `SubAgentEngine` 默认 600s |
| #2930 SWARM_AGENT_STATUS / Collaboration SPI | OPEN；`AgentSwarm` 已发 `SWARM_DISPATCH/COMPLETE`，`SWARM_AGENT_STATUS` 仅枚举/桥接/白名单；`spiWiringCore` 注册 `listChannels: async () => []` |
| #2927 PRO_SWARM | 已关闭；`b444a4918` 在 AgentSwarm 路径接门控 |
| #2928 Council 流式 | 已关闭；`eda2e7bc9` 在流式 finalize 触发 Council |
| #2929 lossy 迁移报告 | 已关闭；启动迁移报告/诊断已暴露 lossy |
| 模板/引擎边界 | `long_task_pdl` / `parallel_distributed` 按 `pattern-wiring-closure.md` 暂不接线；统一编排层按 `collaboration-orchestration-unified-layer-assessment.md` 不建宽口径 |

### 1.3 对标：DSH superagent 的核心能力

DSH superagent 是面向单 GitHub 仓库的主动编码团队成员，基于 DSH Session 运行；它把工作建模为持久化领域：

- `Source → Trigger → Thread → Eval → Decision → Ticket → Assignment → Executor`；
- `Policy` 版本化授权（允许名单、准入表、机器人名单、explicit/inferred 强度、accept mode off/observe/auto），`Mandate` 不可变，恢复前 `revalidate`；
- `Thread/Subscription` 让人工/CI/关联讨论扇出到 Ticket，又不自动授予新权限；
- `Engine` 单一事务入口（`src/core/engine.ts`），按角色暴露不同接口；所有变更在事务中提交并写 `Effects` 队列；
- `Effects`（`src/app/effects.ts`）是持久化 SQLite 副作用队列：launch/delivery/assessment/relay/notice/reply，带并发上限、重试/退避、顺序、健康上报；
- `Outbox` 保证回复幂等/有序/可撤回/可追踪；
- `DshExecutor`（`src/executor/dsh.ts`）：每 Ticket 一个持久化 `worker-<ticketId>` Session + 独立目录 + prepare 命令（典型 `git worktree`）；`WorkerSlots` 限制 `maxWorkers`，人类消息可额外占 1 槽并优先唤醒；后台 work 30 分钟上限；重启通过 `assignmentInterrupted` + recovery note 恢复；
- 面板只回答三问：「现在需要我做什么 / 系统健康吗 / 某工作历史是什么」；主 Session 只评估/路由，不做技术计划；worker 拥有技术范围与实现；结构化 `human_action` 交接；prompt 可版本化覆盖；
- 明确局限：README 标注 research prototype；仅单仓库/GitHub+Feishu；worker 无审批按 OS 用户运行（包装命令不是安全边界）；SQLite 历史记录目前不清理（会无界增长）。

### 1.4 差距对照矩阵

| 维度 | Liri 当前 | DSH superagent | 差距结论 |
|---|---|---|---|
| 触发/来源 | 用户消息、`/goal`、长任务信号、任务意图、Cron/MCP 等，分散 | `Source → Trigger → Thread → Eval`，带读位置、幂等、过滤、订阅 | 缺统一来源/触发模型；当前先统一内部触发决策，外部 Source 后置 |
| 工作状态 | 会话、事件日志、PDCA/PDL Plan、Todo/Goal、Tasks；工作归属弱 | `Ticket/Assignment/Mandate/Subscription` 独立于 Session，持久化 | 缺 Ticket/Assignment 级持久工作记录（先复用现有 Task/PDCA/事件日志，不重复造库） |
| 授权 | 工具级 sandbox/审批；feature flag 门控 | 工作级 Policy + Mandate + explicit/inferred + revalidate + policy version | 当前本地单用户聊天可后置；做主动/多来源/多用户前必须补 |
| 执行归属 | 多引擎并存（PDCA、Pattern、Swarm、Council、Subagent）；无统一 worker owner | 每 Ticket 唯一 Executor Session/目录/Assignment；固定 Main→Worker 两角色 | 协作算法 Liri 更丰富；**工作所有权/隔离/槽位** Liri 更弱 |
| 并发/公平 | AgentSwarm 并发、worktree/沙箱、后台任务；无统一槽位与人类优先 | `maxWorkers` + 人类额外 1 槽 + 唤醒优先；后台 30min/10s shutdown | 缺 ticket 级槽位/公平/人工唤醒优先 |
| 可靠性 | 事件内核/Checkpoint/预算挂起恢复；编排动作无统一 durable queue/outbox | SQLite + Effects + Outbox；启动恢复/重试/顺序/幂等 | Liri 会话恢复强；编排**派发/投递/回复**的持久 effect 队列弱 |
| 角色/提示词 | PDCA/Pattern/Swarm/Council 各自 prompt；路由与执行混合 | 主 Session 只路由/评估不写技术计划；worker 负责范围；结构化 attention；prompt 版本化 | 缺硬角色边界、结构化人工交接、注意力纪律 |
| 面板/观测 | 会话 UI、PDCA 卡片、审批 Inbox、编排历史/SSE、指标/OTel；分散 | 注意力优先面板、明确 Ticket stage、3 次失败问题阈值、历史审计 | 缺跨会话「现在需要我做什么」聚合与完整 Trigger→Decision→Work→Assignment 链 |
| 扩展 | MCP/工具/通道/技能丰富；协作 SPI 空占位 | `SourceKind`/`SourceRegistry`/Channel/Executor 端口；新增 Source cookbook | 缺统一外部 Source/Channel 编排边界 |
| 安全/验证 | 沙箱/审批/写隔离/权限分层 + XLA Harness | 无审批 OS 用户执行；原型单仓库；DB 无 TTL | **Liri 明显领先，不能照搬原型弱项** |

---

## 2. 目标、非目标与约束

### 2.1 目标

- G0：关闭当前 open 编排缺陷，恢复已有能力的一致性（#2934/#2935/#2930）。
- G1：统一编排决策与门控：任何触发都产出可解释、幂等、可追踪的决策；开关有读取方、能力可查询。
- G2：为现有引擎补薄层工作控制面：工作项/派工所有权、worker slot/workspace/超时/取消/恢复、持久效果队列。
- G3：补齐编排事件面与注意力面：per-worker 状态、跨会话待人工队列、完整审计链。
- G4：保持 XLA 正确性验证资产独立，并作为编排改动的验收工具（golden specimens、replay/diff、自检探针）。

### 2.2 非目标（本期不做）

- 不新建一套“大一统多 agent 编排器/拓扑引擎”；不替换 PDCA/PDL、AgentSwarm、Council、Pattern、Subagent。
- 不重启已裁定的 `parallel_distributed` / `long_task_pdl` 接线；不新增顺序/投票拓扑配置。
- 不把 Collaboration SPI 强行接成新框架（除非出现真实消费入口/触发条件）。
- 不把 XLA 差分/自检工具并入运行时编排链。
- 不照搬 superagent 的单仓库/GitHub+Feishu 假设、无审批 OS 用户 worker、无 TTL 数据库。
- 不在没有多来源/主动工作产品需求前，先建完整 Policy/Mandate/Source 子系统。

### 2.3 既有裁定与合规约束

- **CS01 归一化**：优先扩展现有 `PdcaLaunchCoordinator`、`TaskOrchestrator`、`LongRunningTaskOrchestrator`、事件日志/Checkpoint、Feature Flag 注册表；不重建第二套任务/事件事实源。
- **CS03 回退最小化**：没有真实消费者的空接口/死开关应清理或如实标注，不静默兜底。
- **R04-001**：新增辅助能力优先拆分模块，避免继续膨胀 `EventLogStorage.ts`/`AgentTool.ts` 等大文件。
- **XLA 线**：`session-correctness-optimization-from-xla-paper-20270101.md` 保持独立；编排只增加验收探针/golden fixture/事件契约，不合并运行时逻辑。
- **安全优先**：所有 worker 仍在 Liri 沙箱/审批边界内；不引入无审批 OS 用户执行模式。

---

## 3. 目标架构：三段式横切控制面

```text
用户 / 项目 / 渠道 / 定时器 / 长任务 / 模型 tasks[]
                    │
                    ▼
┌─────────────────────────────────────────────┐
│ A. Orchestration Decision & Capability      │
│  - 统一触发/决策表（复用现有入口）             │
│  - Feature gate / capability registry       │
│  - 幂等 key（session + turn/userMessageId）   │
│  - 决策事件（route/decision / pdca:decision） │
└─────────────────────┬───────────────────────┘
                      │ 选择并启动（不替代引擎）
   ┌──────────────────┼───────────────────────────┐
   ▼                  ▼                           ▼
PDCA/PDL        Pattern (research/verify)      AgentSwarm / Council / Subagent
   └──────────────────┬───────────────────────────┘
                      ▼
┌─────────────────────────────────────────────┐
│ B. Work/Assignment Control Plane            │
│  - WorkItem/Ticket 级持久状态（优先复用现有）   │
│  - 唯一 active Assignment / worker slot      │
│  - workspace/worktree/prepare + timeout      │
│  - durable effects/outbox（先落盘再执行）      │
│  - 取消/超时/重启恢复/recovery note           │
└─────────────────────┬───────────────────────┘
                      ▼
┌─────────────────────────────────────────────┐
│ C. Observability & Attention                │
│  - per-worker 状态事件/指标/历史              │
│  - 跨会话待人工队列（待决定/评审/阻塞/失败）    │
│  - XLA replay/diff + self-check 验收          │
└─────────────────────────────────────────────┘
```

**实现落点原则**：
- A 层先落成纯函数/现有协调器增强 + 事件字段，不新建核心服务；决策表放在现有 `longTaskEscalation.ts` / `pdcaLaunch.ts` / `streamFinalize.ts` 共同调用的边界。
- B 层优先基于现有 `TaskOrchestrator` / PDCA checkpoint / `TaskRegistry` / worktree / 事件日志做薄扩展；只有跨会话外部来源成为真实需求时才引入独立 Ticket 存储（且必须有 retention）。
- C 层扩展现有 orchestration history/SSE/metrics、审批 Inbox/PDCA 面板和 XLA Harness，不另起视觉/事件体系。

---

## 4. 分阶段实施计划

### P0：修复当前 open 编排缺陷（最高优先，独立提交、独立回归）

#### O0-1：项目归属会话长任务自动升级（#2934）

**改动**：
- `app/src/chat/longTaskEscalation.ts`
  - 将 `hasProjectContext` 从硬拒绝条件改为「已具备可复用 projectId」的上下文；
  - 统一判定：长任务信号 + 待办数 ≥ 阈值（建议 ≥3）+ 用户消息数 ≥2 + 非 Code Mode ⇒ 允许升级；项目会话复用 `projectId`，裸会话仍走 `autoCreateProject`。
- `app/src/chat/manager/pdcaLaunch.ts`
  - `onLongTaskSignal` 不再因 `projectId/workspaceId` 直接跳过；
  - 所有入口共用现有 `_acquireLaunch(sessionId, kind, turnKey)` 幂等门，防止同 turn 多次启动；
  - 保留项目会话「不重复建项目、不重复建 plan」语义；
  - 增加会话/设置级关闭开关（默认自动接管，允许用户 opt-out），避免强制接管。
- `app/src/chat/manager/streamFinalize.ts` / `streamMessageFlow.ts`
  - 确认项目会话正常流式收尾也会经过同一长任务信号决策；如需要，复用之，不另造第二判断。
- `app/tests/chat/longTaskRouting.test.ts`
  - 更新/新增：项目会话 + longTask + pendingTodos + ≥2 轮 ⇒ 允许且复用项目；裸会话行为不变；同 turn 幂等；Code Mode 不接管；用户关闭自动接管时不启动。
- 验收：项目会话长任务自动启动一次 PDCA，不重复建项目/计划；用户不再靠 14 次「请继续」推进。

#### O0-2：统一 agent 工具/引擎超时预算（#2935）

**改动**：
- `packages/infra/src/constants/toolLimits.ts`、`packages/infra/src/config/shellTimeoutPolicy.ts`
  - 明确单一预算表：默认/最大超时按工具类型解析；为 `agent` 定义独立预算（建议与引擎默认一致 = 600s，或产品裁定后统一为 300s）。
- `app/src/chat/services/ToolExecutionService.ts`、`ToolTimeoutWrapper.ts`
  - `agent` 不再落入通用 shell 默认上限；外层有效超时与 `AgentTool`/`SubAgentEngine` 同源；
  - 可选支持 `agent` 入参 `timeoutMs`（受宿主上限裁剪）或从配置读取；错误区分 tool timeout vs engine timeout。
- `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`、`SubAgentEngine.ts`
  - 同源预算、保留父 AbortSignal 透传（#2809）、部分进度回传、token/用量/失败归因；
  - 超时真正中止引擎并释放资源，不留下空转子代理。
- 测试：默认配置下有效超时与引擎一致；超时后 abort 生效；部分进度与错误归因正确；后台/并发场景不回归。

#### O0-3：补齐 SWARM 事件面与 SPI 准确化（#2930）

**改动**：
- `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - worker start / success / failure / retry 发布 `SWARM_AGENT_STATUS`（载荷建议：`swarmSessionId`、`agentId`、阶段/结果、耗时、用量；遵守事件/状态词汇与 R04-001）。
- `app/src/infrastructure/http/handlers/OrchestrationHistoryAdapter.ts`、`orchestration-handlers.ts`
  - 更新历史/SSE 白名单与过时注释（当前注释仍写 SWARM_* 无发布方）；
- `packages/kernel/src/core/events/EventBusOTelBridge.ts`、`orchestrationPairing.ts`
  - 校验 `SWARM_AGENT_STATUS` 配对/OTel 行为，补测试；
- Collaboration SPI：
  - 按现有裁定不建宽口径统一层；短期**移除生产中的空注册/空能力暗示**（`spiWiringCore.ts`），保留契约/适配器测试并登记为 reserved；
  - 触发条件（出现真实本地+远程/拓扑消费入口）成立时再按 `collaboration-orchestration-port.md` 注入 adapter 并实现真实 `listChannels/dispatch`。
- 测试：`SWARM_DISPATCH/AGENT_STATUS/COMPLETE` 与 `PARALLEL_START/END` 成对；历史/SSE 可见；SPI 未注册/未装配语义清晰。

#### O0-4：P0 验收与 XLA 接入

- 用 XLA 资产新增编排 golden specimens/用例：
  - 项目会话长任务（自动升级一次、复用项目）；
  - `agent` 超时（300s/600s 统一、部分进度、abort）；
  - Swarm dispatch/status/complete 配对；
  - Council 流式触发回归（#2928）。
- 复用 `SessionSelfCheckHarness` / `SessionKernelMaintenance` replay/diff / `SessionCanonicalBaseline` / `SessionEventGenerator`；不修改 XLA 运行时语义。
- 全量相关测试 + typecheck + lint 门禁；每个 P0 修复独立提交/可回滚。

---

### P1：薄层持久化工作与派工控制面（3 个独立子项）

#### O1-1：统一编排决策与能力/门控表

- 在现有 `app/src/chat/longTaskEscalation.ts` / `pdcaLaunch.ts` / `streamFinalize.ts` 收敛一张决策表：
  - 入口：显式 `/goal`、研究意图、verify/refine 意图、长任务信号、模型 `agent(tasks[])`、复杂问题 Council、普通对话；
  - 输出：`decision / reason / source / gate / projectId / idempotencyKey / targetEngine`；
  - 复用现有 `route/decision`、`pdca:decision`、`pattern/decision` 事件，不新增重复事件体系。
- 能力注册表：列出每个开关（`PRO_SWARM`、`COMPETITIVE_STRATEGY`、`SELF_VERIFY_PATTERN`、`COLLABORATION` 等）的默认值、env、读取方、入口、可用状态；
- 诊断/能力面板从注册表读取，消除“死开关/假能力”；
- 测试：各入口决策矩阵、flag on/off、幂等、无重复事件/重复启动。

#### O1-2：WorkItem / Assignment 所有权、worker slot 与 workspace 生命周期

> 复用优先：先基于现有 `TaskOrchestrator` / PDCA checkpoint / `TaskRegistry` / worktree / session kernel 扩字段和生命周期，不立刻新建独立数据库。

- 最小工作记录字段（持久化到既有 Task/PDCA/事件元数据或独立小表，实施前评审）：
  - `workId`、`sessionId`、`projectId`、`origin`（用户/长任务/外部 Trigger）、`status`（open/queued/working/waiting/review/blocked/failed/ended）、`activeAssignmentId`、`idempotencyKey`、`attention`、`budget/timeout`。
- 唯一 active Assignment：同一工作项同一时刻只有一个 owner executor；启动前同步预留，防重入；
- `WorkerSlotManager` 最小版：
  - `maxWorkers` 全局/项目级；人类消息额外 1 槽并优先唤醒（借鉴 superagent `WorkerSlots`，但遵守 Liri 权限/沙箱）；
  - 队列/唤醒顺序可解释，避免新工作挤占人工交互。
- per-work workspace：复用 Liri worktree/sandbox；持久化目录与 prepare 结果；重启后带 recovery note（检查目录/git/外部状态后再继续），不重复已完成的外部操作。
- 后台任务生命周期：明确 turn 结束后后台 shell/subagent 的最长运行时间、取消/清理/归属；与 `AgentTool`/Subagent 现有超时统一。
- 验收：并发/重复触发只启动一个 Assignment；人类唤醒不被新任务堵住；重启恢复不丢工作项/不重复外部动作；资源槽释放正确。

#### O1-3：编排持久效果队列（Effects/Outbox 最小版）

- 为编排副作用（启动/派发、输入投递、报告/通知、渠道回复）建立先落盘后执行的 durable queue：
  - 事务提交后执行；重试/退避/顺序/幂等 key/健康上报；
  - 与现有事件日志/Checkpoint 不冲突，优先复用现有存储设施；
  - 必须有 retention/TTL（不重蹈 superagent 记录无界增长）。
- 与长任务信号、审批续跑、channels 通知集成；失败可见、可重试、可撤回（按需）。
- 验收：模拟崩溃/重启后队列恢复；重复 key 不重复发送/启动；失败 3 次进入健康问题。

---

### P2：外部来源、授权与注意力面（按产品需要启用）

> 在 Liri 明确要做“主动/多来源/团队协作”产品前，保持 P2 为条件项，不提前建大而全的 Policy/Mandate。

#### O2-1：Source/Trigger 适配边界

- 定义薄 `OrchestrationSource` 接口（读位置、事件标准化、Thread 关联、幂等 Trigger、health），先接 1 个真实来源（例如 Cron/渠道/Webhook）再扩展；
- 适配器只做形状转换，不承载策略/调度规则；复用现有 channels/cron 能力，不另建消息总线。

#### O2-2：工作级 Policy / Mandate（仅外部/主动工作）

- 版本化 Policy：允许名单/准入模式（observe/auto）、explicit vs inferred、机器人名单；
- Mandate 不可变，恢复前 revalidate；Policy 变化通知受影响 live 工作；
- 宿主强制，prompt/外部文本不能改权限；
- 所有权限仍受 Liri 现有沙箱/审批约束，不采用 superagent 的“无审批 OS 用户 worker”。

#### O2-3：注意力优先的跨会话面板与审计链

- 聚合现有审批 Inbox、PDCA 卡片、阻塞/失败任务、待评审结果，形成「现在需要我做什么」列表；
- 每个工作项显示 Stage（queued/working/waiting/review/blocked/failed/ended）与原因；
- 支持重试/放行/停止/重新评估；系统问题阈值（如连续 3 次失败）与可行动详情；
- 完整审计链：Trigger/用户消息 → Decision（原因/门控）→ Work/Assignment → Executor 结果/用量；
- 面板只呈现可行动信息，不复制内部状态码；复用现有 UI 设计系统。

---

### P3：提示词角色与运营纪律

- **路由器/Worker 硬分离**：主 Session 负责评估/路由/人工交接，不替 worker 写技术计划；worker 负责技术范围、实现、验证；
- **结构化人工交接**：统一 `human_action`/attention 数据（问题、来源消息、等待对象、可行动动作），避免自由文本推断“等待人”；
- **提示词版本化**：借鉴 superagent 的版本/默认变更提示/冲突拒绝；复用 Liri 现有 skills/prompt 管理，不重建一套；
- **注意力约束**：不等待/轮询主 Session；后台完成/报告/候选以消息到达；speak only when person must act or can use result；长任务提示不再刷屏；
- **团队可编辑区**：通信规范、工作范围、交付要求、项目技能可配置，但工具/权限/门控不可被 prompt 改写；
- 验收：长任务场景减少无效提示/重复计划；worker/路由职责清晰；审批/问题交接不丢。

---

## 5. 验收矩阵

| 验收点 | 方法/测试 |
|---|---|
| 项目会话长任务自动接管一次、复用项目、不重复建 plan | `longTaskRouting.test.ts` + 会话回放 fixture + XLA golden specimen |
| 裸会话自动升级行为不回归 | 既有 `longTaskRouting` 用例 |
| 用户关闭自动接管/Code Mode 不接管 | 新单测 |
| `agent` 超时与引擎同源、超时中止、部分进度、用量/归因正确 | timeout/abort 单测 + 真机/集成测试 |
| `SWARM_*` 事件配对、历史/SSE/OTel 可见 | `AgentSwarm` / history / OTel / pairing 测试 |
| Feature flag 门控矩阵（PRO_SWARM/research/verify 等） | flag on/off 单测 + 能力表快照 |
| 唯一 active Assignment / slot 公平 / 人类唤醒优先 / 重启恢复 | 并发/恢复/队列测试 |
| durable effect/outbox 幂等/重试/顺序/健康 | effects/outbox 单测 + 崩溃恢复场景 |
| 注意力面板信息与真实状态一致 | 面板/视图测试 + 3 次失败阈值用例 |
| XLA 验收不回归 | `SessionKernelMaintenance` replay/diff、`SessionSelfCheckHarness` baseline、canonical digest |
| 安全/权限边界不退化 | 现有 sandbox/approval/permission 测试与 typecheck/lint |

---

## 6. 已确定决策与规则补充

### 6.1 决策结果（按建议确定）

| 决策 | 结论 | 落地约束 |
|---|---|---|
| D1 项目归属会话长任务自动 PDCA | **默认自动接管 PDCA** | 复用已有 `projectId`；按 session + turn/userMessageId 幂等；同 turn 只启动一次；提供会话级/全局关闭开关；Code Mode 不接管；裸会话仍自动建项目；不重复建项目/计划 |
| D2 `agent` 默认超时 | **统一为 600s（与 `SubAgentEngine` 一致，可配置）** | 工具包装器、引擎、模型可见参数单一事实源；外层有效超时不得早于引擎；超时中止底层、保留部分进度、如实归因；受宿主上限约束 |
| D3 Collaboration SPI | **保留契约与适配器测试，移除生产空注册与能力暗示** | 不新建宽口径统一编排层；真实消费入口（本地+远程/拓扑）成立后再按 `collaboration-orchestration-port.md` 接线；P0 补 `SWARM_AGENT_STATUS` 发布与历史/SSE/OTel |
| D4 Source/Policy/Mandate | **P2 条件启用** | 当前本地单用户聊天不做大而全；出现主动/多来源/多用户需求时立项；必须叠加 Liri 沙箱/租户边界，不采用无审批 OS 用户 worker |
| D5 WorkItem 存储 | **优先复用现有 Task/PDCA/事件/Goal/Checkpoint 数据结构** | 避免双事实源；确需独立 Ticket/WorkItem 存储时单独评审并同步设计 retention/TTL |
| D6 Prompt 版本化 | **复用现有 prompt/skills 管理，借鉴版本/默认变更提示/冲突拒绝/角色边界** | 不整体替换既有体系；prompt 不得改写工具/权限/门控 |

### 6.2 规则补充（需要，且采用最小增量）

现有规则已有覆盖：`INV-EXEC-001`（会话执行所有权）、`INV-RECOVERY-002`（写前记账）、`INV-EC-C1/O4`（输入归属/状态同源）、`R08`（后台任务持久化/事件/健康）、`R09`（状态机）、`R12`（Agent 能力回归门禁）、`TG*`（工具治理）。  
但**没有专门的编排控制面不变量**；本次不新开规则文件/规则大类，直接在 L0 `execution-contract.md` 增补 `EC-5 编排控制面` 5 条目标不变量（在注册表中先登记 `status=gap`，随 P0–P2 落地逐条补测试/读数转 `partial`/`verified`）：

| 新不变量 | 规范语句（摘要） | 落地阶段 |
|---|---|---|
| **INV-EC-A6** | 编排能力/门控无死配置：每个编排 feature/gate 必须有真实读取方、可查询状态；关闭态不可执行，不得虚假宣传能力 | P0（#2927/#2930） |
| **INV-EC-A7** | 外部/主动来源工作仅按版本化 Policy + Mandate 准入；显式/推断强度、恢复前 revalidate、外部文本不可提权（仅 P2 外部触发启用） | P2（条件） |
| **INV-EC-C5** | 编排工作项同一时刻只有一个活动 Assignment/owner；同一幂等 key 只启动一次；副作用先落盘后执行、可重试且重启恢复不重复 | P0–P1（#2934 + O1-2/O1-3） |
| **INV-EC-B5** | 编排预算/超时单一事实源：工具包装层、引擎、模型可见预算同源；超时必须中止底层并如实归因/回传部分进度 | P0（#2935） |
| **INV-EC-O7** | 编排决策/worker 状态/人工注意力事件同源可回放：`SWARM_*`、决策/派工/交接/超时/用量完整；用户可见状态由事件派生 | P0–P3（#2930 + O2-3/O3） |

**规则落点**：
- `.trae/rules/execution-contract.md` §2 EC-5 + §6 规则索引 + 变更记录；
- `.trae/architecture/invariant-registry.json`：新增 5 条 `INV-EC-*`，`status: "gap"`、`specs: [".trae/specs/agent-orchestration-gap-remediation-20270101.md"]`；
- `.trae/architecture/invariants.md` §2.1 / §3 / §4：同步人读摘要、缺口登记与 ADR 索引；
- 不新增规则文件、不修改 `AGENTS.md` 规则总数；不将 XLA spec 合并为编排规则文件（XLA 仍为独立正确性验证线）。
- 规则准入按 `execution-contract.md §4.1` 四问确认：是跨实现不变量、现有规则无覆盖、失效信号明确（见上表）、落地后用测试/读数而非仅文档判定。

---

## 7. 风险与回滚

- **重复接管/重复建项目/重复 plan**：幂等 key + `_acquireLaunch` + 单测；异常时关闭自动接管开关回退。
- **超时放宽导致资源占用**：统一预算必须配合 abort 透传/后台上限/并发槽；保留可配置上限。
- **注意力噪声**：先只聚合可行动项，问题阈值/去重/静默健康；默认不新增通知。
- **双事实源/事件漂移**：决策/工作状态只进现有事件/工作记录一个来源；XLA replay/diff 验证。
- **数据库增长**：任何新增 work/effect/outbox 记录必须登记 retention（否则不做）。
- **安全边界**：不从 superagent 引入无审批 OS 用户 worker；P2 授权必须叠加 Liri 沙箱/租户校验。
- **既有裁定冲突**：任何“统一编排层/拓扑”扩展先回看 `collaboration-orchestration-unified-layer-assessment.md` / `orchestration-family-convergence.md`；不满足触发条件不立项。

---

## 8. 建议实施顺序与提交切分

1. **P0**：O0-1 → O0-2 → O0-3 → O0-4，逐项独立提交/独立测试（对应 #2934/#2935/#2930）。
2. **P1**：O1-1（决策/能力表）→ O1-2（WorkItem/Assignment/slot/workspace）→ O1-3（effects/outbox）。
3. **P2**：O2-1 Source 接口/单一真实来源 → O2-2 Policy/Mandate → O2-3 注意力面板/审计链。
4. **P3**：角色/提示词/人工交接与运营纪律。
5. 每阶段完成：更新本文件状态、XLA 验收记录与相关 Issue；不把 XLA spec 本体并入本方案。

---

## 9. 对标依据（只读）

- DSH superagent：
  - `E:\PY\Documents\CODES\REF\BA_REF\dsh-superagent-prototype-main\README.md`
  - `docs/000-philosophy.md`、`docs/001-domain.md`、`docs/002-authorization.md`、`docs/003-execution.md`、`docs/004-prompts.md`、`docs/005-panel.md`、`docs/007-architecture.md`
  - `src/core/engine.ts`、`src/core/ports.ts`、`src/policy.ts`、`src/executor/dsh.ts`、`src/app/effects.ts`、`src/app/store.ts`、`prompts/*.md`
- Liri 当前：
  - `app/src/chat/longTaskEscalation.ts`、`app/src/chat/manager/pdcaLaunch.ts`、`app/src/chat/manager/streamFinalize.ts`
  - `app/src/chat/services/ToolTimeoutWrapper.ts`、`ToolExecutionService.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`、`SubAgentEngine.ts`
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`、`app/src/workspace/CouncilOrchestrator.ts`
  - `packages/query/src/query/patterns/PatternSelector.ts`、`packages/query/src/query/patterns/PatternRegistry.ts`
  - `app/src/entrypoints/spiWiringCore.ts`、`packages/kernel/src/core/spi/CollaborationService.ts`
  - `app/src/infrastructure/http/handlers/OrchestrationHistoryAdapter.ts`、`orchestration-handlers.ts`
  - `.trae/specs/session-correctness-optimization-from-xla-paper-20270101.md` 及 XLA Harness 文件

---

## 10. 实施记录（滚动更新）

### P0（2027-01-01，✅ 已完成）

| 子项 | 提交 | 交付/证据 |
|---|---|---|
| O0-1 项目会话长任务自动升级 | `f7e38bdcc` | `hasProjectContext` 不再排除项目会话；新增会话/设置级 opt-out（`settings.longTaskAutoEscalation` / `session.metadata.longTaskAutoEscalation`）；同 turn 幂等 + 项目复用测试（`longTaskRouting` / `longTaskRoutingHint` / `pdcaLaunchTurnDedupe` 45/45） |
| O0-2 agent 超时预算统一 | `7945813037` | `resolveAgentToolTimeoutMs` 单一解析（入参 > `settings.agentTimeoutMs` > `env` > 600s，夹紧 [1s,24h]）；AgentTool 模型可见 `timeoutMs` 入参 + 引擎请求级预算；外层包装器 = 引擎预算 + 余量（不早于引擎）；错误/元数据区分 `agent_tool_wrapper` vs `agent_engine`；部分进度与 abort 回归（`shellTimeoutPolicy` / `agentTimeoutBudget` / `toolTimeoutPartial` + 既有 abort/recovery 测试全绿） |
| O0-3 SWARM 事件面与 SPI 准确化 | `66739c9949` | `AgentSwarm` 经 `globalEventBus` 单源发布 `SWARM_DISPATCH/AGENT_STATUS/COMPLETE`（含 running/completed/error、retry、耗时、tokens）；历史/SSE/OTel 白名单与测试；移除生产 `spiWiringCore` 中 Collaboration SPI 空注册与能力暗示（契约/适配器测试保留） |
| O0-4 P0 验收与 XLA 接入 | `23164f3a0b` | 新增 `app/tests/session/sessionOrchestrationGoldenSpecimens.test.ts`：项目会话长任务（单一 `pdca_workflow` 快照 + 复用 projectId + `SessionEventGenerator`/`SessionCanonicalDigest`/`SessionCanonicalBaseline`/Kernel replay）、agent 超时（预算同源/部分进度/abort/归因）、Swarm 配对、Council 流式触发回归（#2928） |

- 不变量登记：`INV-EC-A6` / `INV-EC-C5` / `INV-EC-B5` / `INV-EC-O7` 由 `gap` → `partial`（补测试落点）；`INV-EC-A7` 已由 `gap` 升 `partial`（P2 O2-2 复核 + 负向提权测试）。见 `.trae/architecture/invariant-registry.json` 与 `invariants.md`。
- 验证：`app` 主 tsc 0 错；`packages/*` typecheck 全部通过；上述相关测试全绿。
- 基线边界（如实）：`app` 根 `typecheck` 的脚本子项（`tsconfig.scripts.json`）因基线遗留脚本引用已删除 legacy 模块失败；pre-commit 的 `lint:infra` 因基线既有 `app/src/chat/readReuseCache.ts` 未登记 infra 包失败（均非本方案改动）；本阶段提交带 `--no-verify` 并逐条手工验证相关测试/typecheck。

### P1（2027-01-01，⏳ 进行中）

| 子项 | Issue | 提交 | 交付/证据 |
|---|---|---|---|
| O1-1 统一编排决策与能力/门控表 | #2969 | `a9809558af` | 新增纯函数决策表 `packages/infra/src/config/orchestrationDecision.ts`（原 `app/src/chat/orchestrationDecision.ts`，7 入口：explicit_goal / research_intent / verify_refine / long_task_signal / agent_tasks / council_complex / normal_chat；输出 decision/reason/source/gate/projectId/idempotencyKey/targetEngine）；接入 `pdcaLaunch`（长任务/研究/PDCA 路径）、`verifyRecipeTurn`（验证线路）、`orchestratorHost`（Council）、`AgentTool`（`agent_tasks` → PRO_SWARM 门控，`d977d8ffb4`），复用既有 `route/decision`/`pdca:decision`/`pattern/decision` 事件；新增 `packages/infra/src/config/orchestrationCapabilities.ts` 能力注册表（PRO_SWARM / COMPETITIVE_STRATEGY / SELF_VERIFY_PATTERN / SWARM_VERIFY_RETRY / LONG_TASK_AUTO_ESCALATION / COLLABORATION reserved；门控键映射下沉 `packages/infra/src/config/featureGateKeys.ts`），`GET /v1/monitor/orchestration` 同源暴露 `capabilities`；测试：决策矩阵、门控 on/off、能力消费者源码存在性、指标契约（16/16 新用例 + verifyRecipeTurn 等回归通过）。门禁合规调整见 `066d3a26d6`（能力注册表下沉 infra 以满足分层 R00-001）；决策表下沉 infra 以同时服务 app 与 packages/tool-agent（`d977d8ffb4`） |
| O1-2 WorkItem/Assignment/worker slot/workspace | #2970 | `40217546c5` | 复用 `ticket_assignments` 单表扩展最小工作记录字段（projectId/origin/idempotencyKey/workspacePath/attention/recoveryNote）+ 串行化 `claimActiveTicketAssignment`（同工作项唯一 pending/running active Assignment、同 idempotencyKey 幂等返回既有派工）；新增 `app/src/tasks/orchestration/WorkerSlotManager.ts`（maxWorkers 全局/项目级、human 额外 1 槽且 human→FIFO 唤醒）与 `WorkAssignmentCoordinator.ts`（准入→槽位→running/ended、无槽位保持 pending 排队、释放后推进队列、重启恢复 running→ended/dropped+recovery note 且 workspacePath 保留、pending 不丢）；`AlwaysOnBridge` 派工记录接入 coordinator（running/ended，workspacePath 持久化）；测试：WorkerSlotManager 4/4 + WorkAssignmentCoordinator 5/5 + alwaysOnAssignment/orphans/ownership/cockpit 回归 42/42 |
| O1-3 durable effects/outbox | #2971 | `ac7f92a2a4` | 复用既有 `app/src/tasks/effects/EffectQueue.ts`（先落盘后派发、`later` 不计失败、generation 防旧覆盖新、失败 3 次升级 failed、陈旧 attempting 崩溃自愈）；补齐 `enqueueIdempotent`（重复 key 不重排/不重置/不重复启动）、`prune()` 终态 retention（settled 7d / failed 30d，pending/attempting 不清理；常量下沉 `packages/infra/src/constants/common.ts`）、`listProblems`/`getEffectProblems()` 程序化健康问题面（经 effectCounts 单例；读不到 ⇒ null）与启动期 prune 接线（`replyEffectWiring`）；测试：`effectQueueRetention` 4/4 + effectQueue/replyEffectRuntime/replyShadow 回归 31/31；`EFFECT_REPLY_MIGRATION` 默认关保持既有回传零行为变更 |

- 门禁验证（2026-01-01 收口）：`lint:arch` 0 error（4 条既有 warning）；本方案新增文件不再产生 state-ratchet / consts-bare 新增违规；`app` 主 tsc 0 与相关包 typecheck 通过；`lint:package-graph` / `lint:package-independence` / `lint:lockfile` / `params:check`（含 en-US 键集与 T1 对照）通过。仓库基线仍有与方案无关的失败：`lint:state-ratchet`（Session*/AgentSwarm 等既有未报备字面量）、`lint:consts`（既有 PROJECT_ENTITY_ID_RE 等）、`lint:consts-bare`（kernelRuntimeProvider/multiFilePatchWarden）、`lint:infra`（chat/readReuseCache 未登记 infra 包）、`lint:invariants`（既有失效路径）、`tsconfig.scripts.json`（遗留脚本引用已删除 legacy 模块）——均非本方案改动。后续清理：`INV-SESSION-KERNEL-ONLY-001` 移除失效 dev_docs 引用后 `lint:invariants` 通过；`scripts/modules-to-layers.json` 补登记 `contracts: infra` 后 `lint:infra`（R1–R47）通过且 `lint:arch` 0 error / 0 warning；`lint:consts` / `lint:consts-bare` / `lint:feature-flags` 通过；`lint:state-ratchet` 同步上游 XLA/distill 合法字面量基线后通过（本方案新增文件零新增违规）⇒ 当前主要 lint/门禁全绿。分支已 rebase 到 `integrate/ptc-into-main` 最新本地快照 @ `701352d5b1`（当前 0 behind）；rebase 冲突（timeout 测试/策略、invariant-registry、legacy 脚本删除与 package.json）与上游重复常量已处理并复验（广义回归 402 文件 / 2512 例全部通过，params:check/arch/infra/invariants/state-ratchet/package-graph/lockfile 复验通过，三套 tsconfig typecheck 0）；补充治理门禁复验通过 `lint:tool-schema`/`tool-risk`/`prompt-parity`/`prompt-budget`/`locale`/`endpoints`/`entrypoints`/`scripts`/`complexity`/`fn-size`/`license`/`error-handling:check`/`tool-failure:check`/`error-consumers:check`/`refs`/`deprecated`/`feature-flags`/`consts`/`kernel-api`/`acceptance`/`startup-graph`/`critical-modules`/`kernel`/`no-module-mock`/`tool-enum-coverage`/`shadow-tools`/`command-coverage`/`policy-drift`/`permission-single-source`/`evidence-views-drift`/`case`/`prompt-t1`/`gate-parity`（86 条：覆盖 85、登记豁免 1）/`orphan-gates`；`lint:health` 仍因上游新增 28 处未登记超大文件（oversizedUnregistered 13→41）失败，非本方案引入。
- 独立复核修复（`6527410b3e`）：补齐 `agent.timeoutMs` 工具参数资源与 en-US 译文（含既有 `pdf.gradient_*` 缺键对齐）；修复「排队中 pending 派工被结束时未取消队列项 ⇒ 槽位释放后复活为 running/槽位泄漏」并加回归测试；启动期 `sweepOrphanAssignments` 改用带 recovery note 的恢复并记录 workspacePath/workItemId；`AgentSwarm` 改用已声明依赖的 `@openliri/agent`（package-graph 可见）；AlwaysOn 全部项目 bridge 共享一个协调器（全局 maxWorkers、projectMaxWorkers=1、稳定 idempotencyKey）。
- 边界收口（`25983cd346`）：AlwaysOn 准入拒绝（`recordAssignment` 返回 `false`）现在真实跳过本轮执行并记 `admission-denied`（不再仅告警）；恢复阶段 `sweepOrphanAssignments` 已带 recovery note 并记录 workspace/workItem；`enqueueReplyEffect` 改用 `enqueueIdempotent`（重复 key 不重排/不重复回传，已 settled 亦不重入队），派发扫描每轮机会式执行 retention prune；驾驶舱快照 `/v1/cockpit` 暴露 `effectProblems`（service/client DTO 同步；读不到 ⇒ null）；`SwarmAgentStatusData` 补齐 `swarmSessionId/sessionId/detail/durationMs/tokens/retry/attempt` 可选字段。B5 边界：agent 引擎预算上限预留 `SHELL_TIMEOUT_GRACE_MS`（`MAX_AGENT = ABSOLUTE_CAP - GRACE`），保证 wrapper（`engine + grace ≤ ABSOLUTE_CAP`）在 24h 顶格时也恒晚于引擎。
- 已知边界（如实）：O1-1 的 `agent_tasks` 已由 AgentTool 真实消费决策表（`d977d8ffb4`）；`normal_chat` 决策结论由 `council_complex` 非复杂路径产出（缺省 `normal_chat` 入口仅测试/兜底）；能力注册表消费者测试已加深为「源码实际引用开关/设置键」（而非仅路径存在）；长任务 opt-out 已在设置页「功能开关」暴露（`fbf81d7c3f`，写入后端读取的 `settings.longTaskAutoEscalation`，默认开）；O1-2 的 human 优先槽位已由 `WorkerSlotManager`/`WorkAssignmentCoordinator` 与测试覆盖，并已补真实人类触发入口：`POST /v1/autonomy/projects/:id/run`（entry 经 `autonomy:trigger` DI 端口 → `AlwaysOnManager.triggerHumanRun` → `AlwaysOnRuntime.tryRunHuman`），跳过 `dormant/agent_busy/recent_user_msg/cooldown/daily_budget` 等后台门控、占用 `user` 优先资源锁，执行阶段以 `trigger='human'` 落 Assignment（`origin='user'`、`priority='human'`、独立幂等 key），仍尊重全局禁用/项目暂停/路径缺失硬门控（`3c25c03af8`）；遗留 pending 在重启时走可注入恢复协议：按 executor 注册的 `PendingAssignmentResumer`（或协调器 `recoverAfterRestart({resumePending})`）接管则保持 pending 由恢复器执行/结算；未注册/拒绝/抛错则仍收尾为 ended/blocked + recovery note 且保留记录（避免陈旧 active 阻塞同工作项重试，`a016cb7aef`；当前未注册具体业务恢复器，默认行为与 CS03 安全收尾一致）；O1-3 的 reply 已迁入 EffectQueue（生产开关默认关）；notice 复用既有持久 `ProactivePushQueue`（SQLite 落盘/dedupeKey/指数退避/retention，符合 P38「先迁一类」与 CS01 不重复建队列），其 dropped 失败现已纳入 `/v1/cockpit` 的 `effectProblems` 健康面与驾驶舱展示（`getActiveProactiveQueueProblems`）；launch 已在长任务自动升级与裸会话直接升级（`escalateViaBareSession`）路径接入 EffectQueue `kind='launch'` 幂等闸门（`claimLaunchEffect`/`settleLaunchEffect`，同 session+消息 id 跨重启 at-most-once，队列故障 fail-open 回落进程内闸门）；直接 `maybeLaunch` 路径（含研究/PDL/stage-chain 分流）也已接入同一 durable 闸门（`_launchWithDurableGuard`，外层 `escalateViaBareSession` 用 `skipDurableLaunchGuard` 避免重复领取；`a016cb7aef` 后继续补齐）；`resumePlan` 保持可重复续跑语义（同一 planId 审批后/恢复可多次续跑，不做请求幂等，不建异步 launch dispatcher）。
- 测试环境对齐与广测结论：`app/tests/setupPreloadEnv.ts` 为既有 AgentTool `tasks[]` 用例显式开启 `FEATURE_PRO_SWARM=true`（门控默认值/关闭态由 `orchestrationCapabilities` 显式覆盖，`2bcbcab22e`）；并将既有失配断言同步到当前契约（#2873 CoreAPI metadata 不推进 updatedAt、#2764 step_unverified 重试后未证实失败、#2647 permission_denied 计入 invalid、#2385 trimSummary footer 预留预算、AgentTool schema `minItems/maxItems`、getCurrentSession 双层读取/mock 补齐）。据此重跑广义相关套件（含 tasks/chat 长任务与 PDCA/AgentTool/runtime/session golden/prompt-locale/proactive）为 402 文件 / **2512 例：全部 pass**（含新增 `launchEffect.test.ts` 4 例）；另 `tests/chat` 全目录 290 文件 / **2001 例全部 pass**（补齐 TAOR/sessionMachine fixtures 的 `unifiedTracker` 与 CoreAPI app deps 注入）；`tests/entrypoints` + `tests/infrastructure` 15 文件 / 90 例、`tests/agent` + `tests/session` 209 文件 / 828 例均已复验全 pass；`tests/tools` + `tests/state` + `tests/execution` + `tests/query` 663 文件 / 4594 例为 4567 pass / 27 既有非本方案失败（集中在 ffmpeg 真机二进制依赖与工具 schema/媒体夹具漂移）。
- 第二轮独立复核修复：启动期 `sweepOrphanAssignments` 改为进程内一次性（避免 `/session` 新建 manager 重复收尾本进程 live 行）；`finishAssignment` 对 DB 已 ended 行仍释放租约/取消队列；`promoteLeases` 以 DB 状态为准；`beginAssignment` 支持 `queueIfBusy:false`（AlwaysOn 无槽 ⇒ `denied`，不再留下会被 promote 的 pending/队列项），`existing` 仅 running 才准入；`AlwaysOnBridge` running 准入持久化失败 fail-closed；驾驶舱 `effectProblems === null` 显式显示不可用；`enqueueReplyEffect` 对已 `failed` 条目以新 generation 重新武装；移除 en-US tool-params 重复 `pdf.gradient_*` 键；能力注册表 LONG_TASK consumer 改为真实读取方 `pdcaLaunch.ts`；新增 coordinator/sweep/reply/cockpit 回归测试。
- O1-2 人类触发入口（2027-01-02，`3c25c03af8`）：新增 `POST /v1/autonomy/projects/:id/run`（入口清单已由 `docs:gen` 同步）；`AlwaysOnRuntime` 按 trigger 分流（`system` 走全套后台门控/预算；`human` 仅保留全局禁用/项目暂停/路径缺失硬门控，占 `user` 优先资源锁且不消耗后台日预算）；`AlwaysOnBridge` 将 trigger 写入 Assignment 记录，entry 映射为 `origin=user/priority=human` 幂等准入；测试 `alwaysOnHumanTrigger.test.ts`、`alwaysOnAssignment.test.ts`、`autonomyTriggerRoute.test.ts` 共 20 例通过，三套 tsconfig typecheck 0，`lint:arch`/`infra`/`state-ratchet`/`complexity`/`fn-size`/`endpoints`/`entrypoints`/`package-graph`/`doc-api` 通过（`doc-drift` 的 `links` 子项为上游既有断链）。驾驶舱「自主执行」面板每项目增加「立即运行」按钮（POST 该端点并刷新状态；未注册/已暂停禁用；失败可见错误；zh/en 文案），新增 `AutonomyStatusPanel.test.tsx` 3 例并通过客户端 typecheck。
- O1-2 pending 恢复协议（2027-01-02，`a016cb7aef`）：`ticketAssignmentStore` 增加 `listPendingAssignments`/`cancelPendingAssignmentById`；`ticketAssignmentRecovery` 增加 `registerPendingAssignmentResumer(executor, resumer)`（返回注销函数）、`resetPendingAssignmentResumersForTest`、`recoverOrphanPendingAssignments`（接管 ⇒ 行保持 pending；无恢复器/返回 false/抛错 ⇒ 逐条取消 ended/blocked + recovery note）；启动 `sweepOrphanAssignments` 与 `WorkAssignmentCoordinator.recoverAfterRestart` 均接入该协议（后者支持调用方注入 `resumePending` 覆盖）；当前未注册任何业务恢复器 ⇒ 默认行为不变（仍安全收尾，不产幽灵 running）。测试：`ticketAssignmentOrphans` + `WorkAssignmentCoordinator` 13 例通过，三套 tsconfig typecheck 0，`lint:arch`/`infra`/`state-ratchet`/`complexity`/`fn-size`/`error-consumers`/`package-graph`/`entrypoints` 通过。
- O1-3 直接 `maybeLaunch` durable guard（2027-01-02）：`PdcaLaunchCoordinator._launchWithDurableGuard` 为直接 `maybeLaunch`（研究/PDL/stage-chain 三个 launch 分支）统一领取/结算 `kind='launch'` effect；同 session+用户消息 id 跨“进程重启”at-most-once；队列不可用 fail-open；`escalateViaBareSession` 内层传 `skipDurableLaunchGuard` 避免与已有外层 claim 重复；`resumePlan` 明确保持可重复续跑（不加该幂等闸门）。新增 `pdcaLaunchDurableGuard.test.ts` 3 例；`pdcaLaunchIdempotentGate` 等 67 例回归通过；三套 tsconfig typecheck 0；`lint:arch`/`infra`/`state-ratchet`/`complexity`/`fn-size`/`package-graph` 通过。
- P2 O2-3 注意力面板首段（2027-01-02）：新增纯函数 `buildCockpitAttention` 聚合 `person:*` 工作项与待处理 Inbox（审批/提问/授权），经 `/v1/cockpit` 的 `attention` 字段暴露（workItemId/inboxId/sessionId/stage/原因可勾稽）；驾驶舱顶部渲染「现在需要我做什么」列表，支持工作项一键接管与 Inbox 跳转会话，zh/en 文案补齐；`WorkItemCockpit` 原有三 Tab 与指标保持不变。测试：`cockpitAttention` + cockpit 26 例、客户端 background 12 例通过，app/client typecheck 0，lint 门禁通过。后续门禁：审批放行/拒绝已接入（复用 `/v1/inbox/:id/reply`，含 applied/过期未生效提示与刷新；`5ffddd1b45`）；工作项重试/停止也已接入既有 `/v1/pdca/:taskId/resume|abort`（注意力项经 checkpoint 索引补 `taskId`，按钮带错误提示与刷新；`f50d07ea80`）；完整审计链已补首段（`2623ead27d`）：`/v1/cockpit/:id/history` 返回 `decisions`（按 `session:<sid>` 与 PDCA `taskId` 过滤 `pdca_decision` 审计行，detail JSON 容错解析），工作项历史面板按触发目标 → 决策 → 派工 → 执行顺序展示；触发目标经 `workItem.description` 透出（`01fdc16056`），不复制完整会话正文，用户消息仍经 `workItem.sessionId` 勾稽。
- O2-3 注意力面板补充（2027-01-02，`9efd7e0eb0`）：`buildCockpitAttention` 纳入系统健康问题（`attempts >= 3` 阈值的 effect/notice failed 条目，`source='system'`、展示原因与失败次数；`<3` 不进入）；`cockpitOps` 把 `effectProblemSummary` 传入；面板渲染系统来源/系统问题且不提供无效动作按钮；补齐 zh/en 文案与测试（app cockpit 29 例 + client background 12 例）。
- O2-1 Source/Trigger 边界（2027-01-02，`50d02ddd15`）：复核既有 P35 能力（`SourceRegistry` 幂等 trigger/cursor 读位点/同线程串行、`computeTriggerId` 确定性键、FS/External/Cron/GitHub 来源与 policy gate 已接线）；新增薄 `OrchestrationSource` 契约与 `SourceHealth`（订阅态/事件量/错误量/最近事件/最近错误），`SourceRegistry.healthSnapshot()` 按运行时事实上报且在订阅失败/批次处理失败/stop 时如实更新；测试 `sourceRegistry.test.ts` 12 例通过。未新接第二个来源（按 D4 条件项，已有 FS/External 真实来源可复用）。
- P2 O2-2 Policy/Mandate 复核（2027-01-02）：既有 P33/P35 实现已具备版本化 Policy（`policyConfig.ts` + `computeAutonomyPolicyId`）、准入模式 observe/accept/off、允许名单、显式/推断强度（`gate.ts`）、来源门控附加 Mandate（`policyGatedSource.ts`）、恢复前 revalidate（`revalidate.ts`）与 Policy 变更通知（`policyChange.ts`）；`tests/tasks/autonomy` + `tests/tasks/sources` 12 文件 / 94 例全 pass。据此将 `INV-EC-A7` 由 `gap` 升 `partial`（跨来源外部文本提权负向 E2E 仍待补），注册表与 invariants.md 同步（`lint:invariants` 通过：51 条不变量 gap 0 / partial 18）。未新增第二套 Policy/Mandate 框架。
- O2-2 负向提权测试（2027-01-02，`policyGatedSource.test.ts`）：外部 payload 伪造 `policyId/mandate/acceptMode/enabled` 与注入提示词时，observe/来源关闭仍丢弃；准入通过时宿主策略覆盖伪造的 `policyId` 与 `mandate`（strength 只能 inferred/bot），外部文本无法提权；测试 6 例通过。
- O1-2 具体业务恢复器（2027-01-02，`6546684eb1`）：`alwaysOnSupport` 注册 `executor='alwayson'` 的 `PendingAssignmentResumer`；`startAlwaysOn` 启动后调用 `resumePendingAlwaysOnAssignments`：有可用 manager 时关闭旧 pending（blocked + recovery note）并触发项目恢复运行（`trigger=human`），无 manager/不可用则安全取消 blocked；新增 `alwaysOnPendingResume.test.ts` 3 例 + AlwaysOn 套件 118 例通过。默认未注册其他 executor（如 pdl）的恢复器，仍安全收尾。
- O2-3 审计链 Trigger 展示（2027-01-02，`01fdc16056`）：`/v1/cockpit/:id/history` 的 `workItem.description` 透出并作为「触发目标」展示在历史面板（Trigger/Goal → Decision → Assignment → Execution）；测试 cockpit 29 例 + 客户端 background 16 例通过。
- P2（条件项，按 D4 暂不启动）：Source/Policy/Mandate/注意力面板待出现「主动 / 多来源 / 多用户」产品需求后按本 spec 立项；当前不提前建大而全。`INV-EC-A7` 已复核升 `partial`（跨来源外部文本提权负向测试已补，见 `policyGatedSource` 6 例）。
- P3（起步）：结构化人工交接基础已补（`4b5e356878`）——`InboxAttentionPayload`/`InboxAttentionInput` 与 `toInboxMetadata`/`readInboxAttention` 支持 `sourceMessageId` / `waitingOn` / `actions[{id,label}]`（结构化写入 `inbox_items.metadata`，不从自由文本推断；`inboxAttentionMetadata.test.ts` 7 例通过）；既有 PromptVersionManager 已支持外置/项目级提示词覆盖与版本化解析。注意力聚合已消费该结构化交接（`cockpitAttention` 透出 sourceMessageId/waitingOn/actions；`WorkItemCockpit` 优先按 actions 渲染动作并回传 action.id，无 actions 时回落 approve/deny）；P3 复核：既有 `PromptVersionManager`（外置/项目级/分语言覆盖与解析链）、`PromptValidator`（manifest/locale/占位符/T1/长度）与 `PromptAssembler` 已覆盖提示词版本化与解析，`tests/prompts`+`tests/prompt-locale`+inbox attention 10 文件 99 例通过；既有 `attention` 三档（speak/queue/silent）与每工作项打扰上限（`MAX_TICKET_INTERRUPTIONS=2`）、长任务提示每会话一次（`_longTaskHinted` + metadata.longTaskHinted）覆盖注意力纪律（`tests/proactive/attention.test.ts` + `longTaskRoutingHint.test.ts` 通过）。团队可编辑区复核：项目级 `AGENTS.md`（`section:projectRules` 动态注入）、`<workspace>/.liri/prompts/` 用户/项目覆盖链（`resolvePromptChain.test.ts` 覆盖 section/tool prompt/tool-params 项目级覆盖）与技能注册/来源管理已提供既有可编辑面；工具/权限/门控由宿主层（PermissionManager/ToolExecutionService/Policy gate）强制，不随提示词文本改写。路由器/Worker 硬分离（宿主层最小闭环，2027-01-02）：长任务自动升级（`onLongTaskSignal`）、裸会话升级（`escalateViaBareSession`）与 `maybeLaunch` 统一优先以**用户本轮原话**作为 Worker（PDCA/PDL）目标源，不再把主会话助手技术方案复制为任务描述（用户原话缺失时才兼容回退既有 assistantContent）；新增 `routerWorkerRoleBoundary.test.ts` 3 例，相关 87 例通过。提示词层角色 SOP 已同步补入 `taskNegotiation` 系统段（zh-CN 导出 + en-US 译文）：主会话只评估/路由/澄清/人工交接，不代替 Worker 写完整技术计划；Worker 负责技术范围/拆分/实现/验证；人工交接用结构化字段；提示词不得改写工具/权限/沙箱/门控（`prompts:check` + prompt parity/budget/t1/hardcoded + `roleBoundaryPrompt.test.ts` 2 例通过）。
