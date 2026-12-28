# Legacy PlanTool / `/plan` CRUD 兼容边界与删除计划（#1835）

- 状态：登记兼容边界（不新增调用方）
- 关联：#1618 / #1835

## 现状与边界

| 入口 | 事实源 | 定位 |
|---|---|---|
| Plan Mode 计划审阅：`plan` 工具 `action="submit"` + 会话 `metadata.planArtifact` | 会话 metadata（持久化、历史修订、审阅状态、`plan/artifact` 事件） | **唯一权威的计划审阅/批准/执行工件** |
| `plan` 工具 `action=create/list/get/update/delete/execute`（`PlanTool.plans: Map`） | 进程内 `Map`（非持久化） | legacy 兼容入口，仅保留既有调用兼容 |
| `/plan show/create/add/remove/clear/execute` 命令 | `taskRegistry` 轻量手工待办清单 | legacy 手工清单兼容，不参与 Plan Mode 审阅 |

## 兼容规则

1. 新功能、模型提示词与 UI 只消费 `metadata.planArtifact`（`PlanArtifact`），不再新增对 legacy `PlanTool` CRUD 或 `/plan` 清单子命令的生产依赖。
2. legacy CRUD 的进程内 `Map` 不承诺跨进程持久化；如需持久计划，使用 `action="submit"` 或任务编排体系。
3. `/plan <message>` / `/plan off` 已切换到 Plan/Do 工作模式与 `metadata.planArtifact`；`/plan` 旧子命令仅保留兼容。
4. 任何新工具/命令若需计划审阅状态，必须读取 `resolvePlanArtifactFromMetadata`，不得复制第二份审阅状态。

## 删除计划（后续独立批次）

- 前置门禁：全仓无生产调用方消费 `PlanTool` legacy CRUD；相关回归仅剩兼容测试；文档与工具描述已迁移至 submit。
- 删除顺序：先下线 `/plan` 旧子命令帮助与路由 → 移除 `PlanTool` Map 分支与 `PlanData` 旧类型 → 清理兼容测试与基线项。
- 删除前须在本文件更新决策记录并补迁移说明；在此之前保留兼容并禁止新增依赖。
