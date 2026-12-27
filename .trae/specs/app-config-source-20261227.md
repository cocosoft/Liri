# 应用模型配置 source 一致性修复方案

- Issue: [#1030](https://github.com/cocosoft/Liri/issues/1030) `[bug] app-config 写入未标记 source=user 且 getAllConfigs 漏返回 source，显式任务路由不生效`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/models/AppModelConfigService.ts`
  - `app/src/ai/api/ConfigAPI.ts`
  - `app/tests/ai/appConfigSource.test.ts`（新增）

## 1. 目标与根因

1. `ConfigAPI.handleSetAppConfig` 写入未传 `source` ⇒ 默认/沿用 `'seed'`，`resolveModelRoute` 显式配置优先仅认 `'user'`，通过 app-config API 保存的任务模型不生效；
2. `AppModelConfigService.getAllConfigs` 映射漏返回 `source`（`getConfig` 有），列表接口与单条接口契约不一致。

**成功标准**：
- `AppModelConfigService` 共享 `rowToAppModelConfig(row)`（含 `source: r.source === 'user' ? 'user' : 'seed'`），`getConfig`/`getAllConfigs` 复用；
- `ConfigAPI.handleSetAppConfig` 调用 `setConfig(..., { ..., source: 'user' })`；
- 源码接线测试锁定（当前缺失，RED）。

## 2. 实施原则

- 不改变 `setConfig` 默认 source（系统播种仍 seed）；只有 HTTP 写入路径显式 user；
- 不改变 DB schema；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/appConfigSource.test.ts`：
  - `ConfigAPI.handleSetAppConfig` 块包含 `source: 'user'`（当前缺失，RED）；
  - `AppModelConfigService.ts` 包含 `function rowToAppModelConfig(` 与 `/source:\s*\(?r\.source === 'user' \? 'user' : 'seed'\)?/`（当前缺失，RED）；
  - `getConfig` 块与 `getAllConfigs` 块均调用 `rowToAppModelConfig(`（当前 `getAllConfigs` 未映射 source，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `AppModelConfigService.ts`：
  - 模块级新增 `rowToAppModelConfig(r: Record<string, unknown>): AppModelConfig`（字段与现 getConfig 映射相同 + source）；
  - `getConfig` 用该函数替换内联映射；
  - `getAllConfigs` 用 `(rows as Record<string, unknown>[]).map(rowToAppModelConfig)`。
- `ConfigAPI.ts` `handleSetAppConfig`：`setConfig(appType, { model..., providerId..., fallbackModel..., fallbackProviderId..., source: 'user' })`。

### Task 3：验证与交付

- 运行新测试 + `resolveModelRoute`、`resolveModelRouteExplicitAsync`、`ModelRouterSetTasks`、`modelConfigRefs`、`appConfigSource`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1030`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 源码接线测试锁定共享映射与 API source；既有路由优先级测试回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| HTTP 写入即 user 是否影响系统播种 | 系统播种走 `ModelRouter.setTasks` 等内部路径默认 seed；仅 ConfigAPI HTTP 写入标记 user |
| 旧行 source 缺失 | 映射统一归一为 seed（与 getConfig 既有逻辑一致） |
| getAllConfigs 字段新增 source | 仅补字段，兼容旧调用方 |
| 映射提取行为变化 | 与 getConfig 原逻辑逐字段一致 |

## 6. 明确不做

- 不改 `resolveModelRoute` 优先级规则。
- 不改 `setConfig` 默认 source。
- 不新增 app-config 请求体校验（另案）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1030）
- `AppModelConfigService.ts`：新增共享 `rowToAppModelConfig(row)` 映射（含 `source: r.source === 'user' ? 'user' : 'seed'`）；`getConfig` 与 `getAllConfigs` 均复用，列表接口补齐 `source`。
- `ConfigAPI.ts` `handleSetAppConfig`：`setConfig` 显式传 `source: 'user'`，经 HTTP API 保存的任务模型在 chat 类 route 上按 N-46 显式配置优先生效。
- 新增 `appConfigSource.test.ts` 锁定共享映射与 API source 接线。
- 验证：模型配置/路由定向回归 **17 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/project`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
