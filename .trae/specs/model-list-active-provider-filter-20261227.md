# 模型列表活跃供应商过滤修复方案

- Issue: [#805](https://github.com/cocosoft/Liri/issues/805) `[bug] GET /v1/models 未过滤停用供应商的模型，列表可见但切换/路由必失败`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/modelListActiveProviderFilter.test.ts`（新增）

## 1. 目标与根因

`handleListModels` 注释要求仅纳入匹配的活跃供应商模型，但代码只判断 `if (!matchingProvider) continue`；DB 供应商 `isActive=false` 时模型仍被返回（`enabled` 取模型自身值可能为 true），前端展示该模型但切换/路由必因供应商未激活失败。

**成功标准**：
- `handleListModels` 在 `matchingProvider` 不存在或 `matchingProvider.isActive` 为 false 时跳过该模型（位置在 `models.push` 前）；
- 运行时兜底 provider 构造 `isActive: true` 保持不变，环境变量/未落库 Provider 模型仍可见；
- 不改变模型列表返回结构。

## 2. 实施原则

- 与既有注释、任务分工校验（provider.isActive）、切换校验口径一致；
- 单点小改动，不抽公共 helper；TDD 先行（源码接线断言）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelListActiveProviderFilter.test.ts`：
  - 读取 `ModelRuntimeAPI.ts` 切片 `handleListModels`；
  - 断言包含 `if (!matchingProvider || !matchingProvider.isActive) continue;`，且位置早于 `models.push(`；
  - 先跑确认失败（RED）。

### Task 2：实现

- `ModelRuntimeAPI.ts`：过滤条件改为
  ```ts
  if (!matchingProvider || !matchingProvider.isActive) continue;
  ```
  （保留注释说明）。

### Task 3：验证与交付

- 运行新测试 + `disabledModelSwitchGuard`、`modelTestProviderLookup`、`modelDefaultProviderLookup`、`smartRouterActiveTier`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #805`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定过滤条件与 `models.push` 相对顺序。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 环境变量/未落库 Provider 模型被误过滤 | 运行时兜底 `matchingProvider.isActive: true` 保持 |
| 管理页希望看到停用供应商模型 | 注释/既有契约声明仅活跃供应商；停用模型不可用，避免展示不可用入口 |
| 影响列表其它字段 | 仅增加跳过条件，不改返回结构 |

## 6. 明确不做

- 不改 `ProviderManager.listProviders` 返回内容。
- 不改模型列表按 provider 匹配逻辑。
- 不改前端 ModelSwitcher（#776 已过滤模型自身 enabled）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #805）
- `ModelRuntimeAPI.handleListModels`：过滤条件改为 `if (!matchingProvider || !matchingProvider.isActive) continue;`，停用 DB 供应商的模型不再进入 `/v1/models` 列表；运行时兜底 provider 保持 `isActive: true`。
- 新增 `modelListActiveProviderFilter.test.ts` 锁定过滤条件及 `models.push` 相对顺序。
- 验证：定向回归 **18 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`domainSnapshotOps.ts`、`tests/http`、`tests/knowledge`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
