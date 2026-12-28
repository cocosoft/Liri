# 编排模式决策矩阵与路径收敛清单（#1619，2026-12-28）

> 对标 Anthropic《Building Effective Agents》：**Simplicity 优先** —— 默认从最简单路径开始，
> 只有当明确可测的收益出现时才升级复杂度；以 ground truth（工具结果/测试/门禁）度量迭代。
> 机器可读登记：`shared/utils/orchestrationModeMatrix.ts`
> （`ORCHESTRATION_DECISION_MATRIX` 与 `ORCHESTRATION_MODE_MATRIX` / `ORCHESTRATION_DEAD_OR_OVERLAP_PATHS`）。

## 一、7 类编排模式决策矩阵

| 模式 | 默认倾向 | 何时使用 | 何时避免 | Liri 承接路径 |
|---|---|---|---|---|
| direct_answer | **default**（默认首选） | 简单问答/单步任务，无需外部证据或工具编排 | 需要事实检索、文件改动、多步验证 | `standard_chat` |
| prompt chaining | escalate | 固定顺序步骤，步骤间有程序化 gate 校验中间产物 | 单步可完成或步骤间无需检查 | `workflow_engine`（gate/else/loop） |
| routing | escalate | 输入类别差异明显，需要不同预设/模型/工具面 | 单一流程覆盖全部输入 | `route/decision` + 任务类别预设（coding/research/agent/general） |
| parallelization | escalate | 独立子任务可并行扇出，或多视角投票 | 强依赖或共享写状态 | `OrchEngine` / `AgentSwarm` / `forEach` 聚合 |
| orchestrator-workers | escalate | 子任务数量/内容需动态拆解并汇总 | 可静态拆为固定步骤（优先 prompt chaining） | `pdca_stage_chain` / `agent_swarm` |
| evaluator-optimizer | escalate | 有明确验收标准、多轮反馈可测提升 | 无机器可验证标准或首轮即满足 | `pattern_verify` / workflow `loop`（evaluator gate） |
| autonomous_agent | **last_resort** | 开放目标、需环境多轮试探，且已设预算与停止条件 | 可用固定工作流/单轮回答解决 | `plan_driven_loop` / `pdca_stage_chain` |

### 默认开关与灰度依据

| 能力 | 开关 | 当前默认 | 依据/回退 |
|---|---|---|---|
| 自校验 / 多轮精修（verify 线路） | `SELF_VERIFY_PATTERN` | **true**（2026-11-16 起） | 可用 `FEATURE_SELF_VERIFY_PATTERN=false` 或设置页关闭；`/patterns stats` 提供命中/应用计数基线 |
| 研究对抗编排 | `COMPETITIVE_STRATEGY` | false | 显式开启后由 `pattern/decision` 度量 |
| Code Mode | `CODE_MODE` + `CODE_MODE_TRAFFIC_PERCENT` | false / 0% | 按 message hash 百分比灰度，事件落 `route/decision` |
| 路由预设 | `route/decision` | 默认开启（无新门控） | 工具面只做减法；`route/decision` 事件可回放与统计 |

## 二、Liri 内部编排路径登记（单一事实源）

`shared/utils/orchestrationModeMatrix.ts#ORCHESTRATION_MODE_MATRIX` 登记每条路径的
归属、触发信号、决策事件与收敛边界；`pattern_verify` 对应 `self_verify` + `iterative_refine`
共享 `verify` 线路，`pattern_research` 对应 `competitive_strategy`。面板与测试消费同一份
`patternAssembler` 目录（可达性 / 装配状态 / 外部驱动承接方），不得把未接线模式报为可用。

## 三、已删除 / 待收敛重叠路径清单（可执行迁移项）

| 路径 | 状态 | 替代承接 | 可执行动作 |
|---|---|---|---|
| `LocalWorkflowTask` | **removed** | `workflow_engine / WorkflowTemplateProvider` | 已删除；禁止重新引入 |
| `FlowEngine` | **removed** | `workflow_engine / WorkflowTemplateProvider` | 已删除；禁止第二套工作流引擎 |
| 旧 `/plan` CRUD（`taskRegistry`/`taskOrchestrator`） | compat_only | 会话级 Plan Mode + `plan(action=submit)` 审阅工件 | 仅历史兼容；新计划入口统一走 Plan Mode；后续按 `code-deletion.md` 收敛 |
| `parallel_distributed` pattern 选择 | external_driven | `OrchEngine`（拓扑分批 + 批内并发） | pattern 目录如实标不可达；不新增触发规则 |
| `long_task_pdl` pattern 选择 | external_driven | `PlanDrivenLoop`（快速路径独立驱动） | 不经 pattern 装配；以 `route/decision(mode=plan_driven)` 留痕 |

## 四、遥测与复盘

- 每轮（聊天 / PDCA / 子代理）落 `route/decision`（log-only）：`mode`、`reasons`、
  `taskCategory`、`presetId`、`role`、`toolSurface`、`modelTaskType`、`confidence`、`source`，
  以及可选的 `costUsd` / `latencyMs` / `success` / `gateResult` / `userCorrection`。
- 聚合入口：`app/src/tasks/evolution/routeDecisionStats.ts`
  （`summarizeRouteDecisions` / `summarizeRouteDecisionOutcomes`）；
  模式决策统计：`app/src/tasks/evolution/patternDecisionStats.ts` + `/patterns stats`。
- 路由分类样例基线与门禁见 `app/tests/chat/routeDecision.test.ts`、
  `app/tests/chat/issue1619RoutingPresets.test.ts`。
