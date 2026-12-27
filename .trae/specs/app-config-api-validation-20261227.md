# app-config API 校验与删除默认配置状态码修复方案

- Issue: [#1076](https://github.com/cocosoft/Liri/issues/1076) `[bug] app-config API 写入未校验字段类型且删除 default 返回 500`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/appConfigValidation.ts`（新增）
  - `app/src/ai/api/ConfigAPI.ts`
  - `app/tests/ai/appConfigApiValidation.test.ts`（新增）

## 1. 目标与根因

`handleSetAppConfig` 直接强转 body 字段，非字符串值可写入 DB/异常；`handleDeleteAppConfig('default')` 触发 `deleteConfig` 的 AppError，API 返回 500 而非 400。

**成功标准**：
- `validateAppConfigPayload`：顶层对象；model/providerId/fallbackModel/fallbackProviderId 可选但提供时必须 string（允许空串）；未知字段忽略；非法 `{ok:false,message}`；
- `handleSetAppConfig` 先校验失败 400（早于 setConfig），成功用校验 payload + `source:'user'`；
- `handleDeleteAppConfig` 对 `default` 直接返回 400（早于 deleteConfig）；
- 单测 + 源码接线测试锁定。

## 2. 实施原则

- 校验独立纯模块；handler 仅接线；TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/appConfigApiValidation.test.ts`：
  - 导入 `validateAppConfigPayload`（不存在 ⇒ RED）；
  - 非法：null/数组；各字段为 123/null/对象/数组 ⇒ ok:false；
  - 合法：`{model:'m', providerId:'p', fallbackModel:'f', fallbackProviderId:'fp', unknown:'x'}` ⇒ 归一仅已知字段；空串字段允许；
  - 源码接线：handleSetAppConfig 块含 validate 调用与 `sendError(res, validation.message, 400)` 且在 `setConfig(` 之前；handleDeleteAppConfig 块含 `appType === 'default'` 400 且早于 `deleteConfig(`。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `appConfigValidation.ts`：`AppConfigPayload` 接口与 `validateAppConfigPayload`（plain object + 四字段 string 校验 + 仅返回已知字段）。
- `ConfigAPI.ts`：
  - import validator；
  - `handleSetAppConfig` 解析 body 后校验，失败 400 return；成功 `setConfig(appType, { ...validation.payload, source: 'user' })`；
  - `handleDeleteAppConfig` 调用 `deleteConfig` 前检查 `appType === 'default'` 返回 400。

### Task 3：验证与交付

- 运行新测试 + `appConfigSource`、`resolveModelRoute`、`resolveModelRouteExplicitAsync`、`ModelRouterSetTasks`、`modelConfigRefs`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1076`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯校验覆盖字段类型边界；接线测试锁定 400 位置与 default 保护。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 空串清除字段语义 | 允许 string 空串，保持 setConfig `model:''` 清空能力 |
| 未知字段 | 忽略，避免破坏扩展调用方 |
| default 删除路径 | 显式 400 早于 service，避免无意义异常与 500 |
| source=user | 保持 #1030 行为 |

## 6. 明确不做

- 不改 AppModelConfigService/DB schema。
- 不校验 model 是否存在/启用（另案）。
- 不改其他 ConfigAPI 端点。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1076）
- 新增 `appConfigValidation.ts`：`validateAppConfigPayload` 校验顶层对象与 model/providerId/fallbackModel/fallbackProviderId 可选字符串，仅返回已知字段。
- `ConfigAPI.ts`：`handleSetAppConfig` 解析 body 后先校验失败 400（早于 setConfig），成功用 `validation.payload` + source user；`handleDeleteAppConfig` 对 default 直接返回 400（早于 deleteConfig）。
- 新增 `appConfigApiValidation.test.ts` 覆盖纯校验与 handler 接线。
- 验证：模型配置/路由定向回归 **21 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/project`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
