# 编排方式选型（Phase 2 Task 2-3，2026-12-26）

| 场景 | 首选 | 说明 |
|---|---|---|
| 确定性、需审计的多步骤流程 | **workflow 模板** | 显式步骤/依赖/策略，事件可回放；`kind:'agent'` 委派子代理，`kind:'team_task'` 建任务板条目；并行 workers 用 `forEach` + 调度器，不直接调用 `AgentSwarm` |
| 开放式、需要判断/探索 | **agent / Team** | 允许自主选择工具与路径；失败/预算/深度继承既有归因 |
| 跨轮目标推进 | **Goal / PDCA** | 长周期目标状态机与阶段循环 |
| 程序化数据处理 | **repl / code_run** | 不恢复模型自撰 JS 工作流脚本工具（DSH v0.3.0 已移除） |

边界规则：
- 工作流 `agent` 步骤只能经公开 `agent` 工具执行（继承父会话权限/预算/深度上限）；
- 工作流 `team_task` 步骤只能复用 `kanban` 团队任务板表与 CAS 语义；
- 模板 `policy.allowSideEffects` 缺省 `none`，使用 `agent`（external）或 `team_task`（local）必须显式声明并由权限链判定。
- 写步骤命中 `ask` 且带会话上下文时，权限层提交 Inbox 审批卡（`ptcSubcall` 标记抑制聊天续跑），Provider 同一 run 内轮询审批：批准后重试同一步继续，拒绝/过期/取消如实失败；无审批卡时才返回 `pendingApproval/inboxId` 与重跑指引。等待为进程内长轮询，重启不恢复。
- 内层步骤不继承外层 `policyContext.permissionAuthorized/autoApproved`（Provider 剥离后再经 `ToolManager` 逐步骤授权），避免「外层已批准」绕过模板写步骤权限链。
