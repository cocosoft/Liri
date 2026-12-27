# 智能路由配置更新请求校验修复方案

- Issue: [#711](https://github.com/cocosoft/Liri/issues/711) `[bug] PUT /v1/router/config 缺少请求校验：非法 JSON/config 返回 500 或污染运行时与持久化配置`
- 日期：2026-12-27
- 状态：**实施中**（事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/infrastructure/http/handlers/router-config-validation.ts`（新增）
  - `app/src/infrastructure/http/handlers/config-handlers.ts`
  - `app/tests/ai/routerConfigUpdateValidation.test.ts`（新增）

## 1. 目标与根因

`handleRouterUpdateConfig` 直接 `JSON.parse(body)` 后 `router.updateConfig(config)`，未处理 JSON 解析错误/缺少 config/字段类型错误/未知字段，导致非法请求返回 500 或把非法配置写入运行时与 GlobalConfig。

**成功标准**：
- 非法 JSON、config 缺失/非对象、字段错误类型/非法枚举/未知字段 ⇒ 400 + 明确 code/message（`invalid_json`/`invalid_config`），且不调用 `router.updateConfig`、不写 GlobalConfig、不广播；
- 合法部分/完整配置（含 judge/tiers/fallback/retry/stats）校验通过并透传已知字段；
- 校验逻辑为纯函数可单测，handler 接线锁定顺序。

## 2. 实施原则

- 纯函数校验器独立文件，不引入跨层类型依赖（本地结构 patch 类型与 RouterConfig 可选字段兼容）；
- 未知字段明确拒绝，字段仅接受 RouterConfig 已知键与严格类型/枚举；
- 不修改 `SmartRouter.updateConfig` 合并逻辑（#626）；持久化/广播沿用 patch；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/routerConfigUpdateValidation.test.ts`：
  - 导入 `validateRouterConfigPatch`（当前模块不存在 ⇒ RED）；
  - 非法 top-level：`null`、`[]`、`'x'`、`123` ⇒ `ok:false`；
  - 错误字段：`enabled:'false'`、`defaultTier:'bogus'`、`sessionSticky:'no'`、`judge:{provider:'p'}`（缺 model/timeout）、`fallback:[{provider:'p'}]`（缺 model）、未知字段 `{foo:1}` ⇒ `ok:false`；
  - 合法部分更新 `{enabled:true, defaultTier:'complex', sessionSticky:false}` ⇒ `ok:true` 且 config 精确等于输入已知字段；
  - 合法完整字段（tiers 四档/judge/fallback/retry/stats）⇒ `ok:true` 且字段保留；
  - 源码接线：`config-handlers.ts` 含 `validateRouterConfigPatch`、`invalid_json`、`invalid_config`，且校验失败分支在 `router.updateConfig` 之前。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `router-config-validation.ts`：
  - `export interface RouterConfigPatch { enabled?; defaultTier?; sessionSticky?; judge?; tiers?; fallback?; zeroUsageRetry?; transientRetry?; stats? }`（本地结构类型）；
  - `export function validateRouterConfigPatch(value: unknown): { ok: true; config: RouterConfigPatch } | { ok: false; message: string }`；
  - 顶层普通对象校验；逐字段类型/枚举校验（defaultTier 四档、judge provider/model 非空 string + timeoutMs finite >0、tiers 仅四档且值含 string model、fallback 项 provider/model string、retry/stats 完整对象字段类型）；未知 key 拒绝；返回仅包含提供字段的新对象。
- `config-handlers.ts` `handleRouterUpdateConfig`：
  - 单独 `try { parsed = JSON.parse(body) } catch { sendApiError 400 invalid_json; return; }`；
  - `const parsedRecord = ...; const validation = validateRouterConfigPatch(configValue); if (!validation.ok) { sendApiError 400 invalid_config message; return; }`；
  - 之后使用 `const config = validation.config` 执行既有 router 检查/updateConfig/持久化/广播逻辑。

### Task 3：验证与交付

- 运行新测试 + `smartRouterUpdateConfig` + `smartRouterJudgeWiring` + `smartRouterPhaseAndJudge` + `smartRouter` 相关回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #711`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯函数覆盖非法 top-level/字段/未知字段/合法部分与完整配置；源码接线断言校验先于运行时写入。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 拒绝现有前端字段 | 允许 RouterConfig 全部已知键（含 judge/tiers/fallback/retry/stats）；RouterConfigPanel 只发 3 字段 |
| 与 RouterConfig 类型漂移 | patch 结构逐字段与 `ai/router/types.ts` 对齐，handler 传入 updateConfig 结构兼容 |
| JSON 解析失败误返回 500 | 单独 catch 返回 400 invalid_json |
| 持久化/广播被污染 | 校验失败提前 return，不触碰 router/configManager/broadcast |

## 6. 明确不做

- 不改 `SmartRouter.updateConfig` 合并实现。
- 不改前端 `routerService`/`RouterConfigPanel` 接口形状。
- 不新增路由配置字段。

## 7. 实施结果（待回填）

- 待实施完成后回填测试输出与提交号。
