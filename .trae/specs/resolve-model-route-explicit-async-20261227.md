# resolveModelRoute 显式配置异步解析修复方案

- Issue: [#760](https://github.com/cocosoft/Liri/issues/760) `[bug] resolveModelRoute 显式任务配置用同步 resolve，UUID 缓存未命中时首请求绕过用户配置`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/resolveModelRoute.ts`
  - `app/tests/ai/resolveModelRouteExplicitAsync.test.ts`（新增）

## 1. 目标与根因

`resolveModelRoute` 层 1 显式配置分支（source=user）使用同步 `mr.resolve(taskType)`；UUID 配置在 `uuidToModelName` 缓存未命中时同步 resolve 返回空并仅触发预加载，导致显式配置被绕过，落到 SmartRouter 档位。该函数为 async 且最终回退已使用 `mr.resolveAsync`（含 DB 兜底）。

**成功标准**：
- 显式配置分支使用 `await mr.resolveAsync(taskType)`，缓存未命中时通过 DB 兜底解析出模型名并直接返回，不调用 SmartRouter；
- 仍解析不出模型名时回落原 SmartRouter/静态路由逻辑（现有测试行为保持）；
- 不泄漏 UUID 原文。

## 2. 实施原则

- 仅替换显式配置分支的解析调用并更新相关注释；
- 复用 `ModelRouter.resolveAsync` 既有 UUID DB 兜底与能力校验；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/resolveModelRouteExplicitAsync.test.ts`：
  - spy `appModelConfigService.initialize`（resolve undefined）与 `getConfig`（返回 `{appType:'chat', model:'uuid-explicit', source:'user', updatedAt:0}`）；
  - spy `ModelRouter.getInstance()` 返回 `{ resolve: () => '', resolveAsync: async () => 'deepseek-explicit' }`（模拟 UUID 缓存 miss + DB 兜底）；
  - spy `coreAPIModule.getCoreAPI` 返回 `{ getSmartRouter: () => ({ resolve: async () => { smartCalled = true; return { model: 'deepseek-smart' }; } }) }`；
  - 调用 `resolveModelRoute(RouteKey.CHAT)` ⇒ 返回 `'deepseek-explicit'` 且 `smartCalled === false`（当前返回 deepseek-smart 且 smartCalled=true，RED）；
  - finally restore spies。
- 先运行确认失败（RED）。

### Task 2：实现

- `resolveModelRoute.ts`：层 1 改为：
  ```ts
  const configured = await mr.resolveAsync(taskType);
  if (configured) return configured;
  ```
  注释更新：显式配置经 `resolveAsync` 解析（UUID 缓存 miss 走 DB），仍解析不出则落下方档位（不返回空/UUID）。

### Task 3：验证与交付

- 运行新测试 + `resolveModelRoute.test.ts` + `smartRouter*`/`sessionStickyRouting` 回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #760`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 新测试锁定 UUID cache miss + DB 命中时显式配置优先且不调用 SmartRouter；既有测试确保解析为空时仍回落档位。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| resolveAsync 能力校验抛错被 catch 吞掉后落 SmartRouter | 既有 try/catch 保留并 handleError 留痕；与最终回退口径一致 |
| 既有 resolveModelRoute 测试 | 测试 fake 已提供 resolveAsync，行为一致 |
| 同步调用方 | resolveModelRoute 本身为 async，无调用面变化 |

## 6. 明确不做

- 不改 `ModelRouter.resolveAsync` / `resolve` 实现。
- 不改 SmartRouter / 档位解析逻辑。
- 不改显式配置持久化/读取逻辑。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #760）
- `resolveModelRoute.ts`：层 1 显式配置（source='user'）分支改为 `const configured = await mr.resolveAsync(taskType)`，UUID 缓存未命中时走 DB 兜底并直接返回，不落到 SmartRouter；仍解析不出时保持回落下方逻辑；更新注释。
- 新增 `resolveModelRouteExplicitAsync.test.ts`：fake resolve 返回空 + resolveAsync 返回 `deepseek-explicit` ⇒ 返回显式模型且不调用 SmartRouter。
- 验证：定向回归 **29 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
