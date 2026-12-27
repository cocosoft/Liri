# SmartRouter lastActiveTier 早返回路径修复方案

- Issue: [#750](https://github.com/cocosoft/Liri/issues/750) `[bug] SmartRouter 早返回路径未更新 lastActiveTier（黏性/关闭/能力路由状态陈旧）`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/SmartRouter.ts`
  - `app/tests/ai/smartRouterActiveTier.test.ts`（新增）

## 1. 目标与根因

`lastActiveTier` 仅在 `resolve()` 阶段偏好分支与 `decide()` 主决策层更新；会话黏性命中、智能路由关闭回退（`decide`/`resolve`）、能力路由早返回均未更新，导致导出的 `getLastActiveTier()` 返回陈旧档位。

**成功标准**：所有返回 `RouteDecision` 的路径都写入 `lastActiveTier = decision.tier`：
- `decide()` 层 1 关闭回退 `fallbackToModelRouter`；
- `decide()` 层 3 黏性命中；
- `resolve()` 关闭分支；
- `resolve()` 能力路由分支；
- 既有主决策/阶段分支保持。

## 2. 实施原则

- 仅更新全局状态写入点，不改决策模型/档位/返回结构；
- 测试用 fake `ModelRouter.getInstance()` + fake `SessionRouterStore` 锁定行为；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/smartRouterActiveTier.test.ts`：
  - spy `ModelRouter.getInstance()` 返回 `{ getPhaseMapping:()=>({}), resolveWithPhase:()=>'', resolve:()=>'static-model' }`，finally restore；
  - 用例 1（黏性命中）：router 先以 classifyLocal `reasoning` `decide` 将 `getLastActiveTier()` 置为 reasoning；构造带 fake sessionStore（返回 simple/m-sticky）的 router，`decide(msg,'sess')` 命中黏性 ⇒ decision.tier simple 且 `getLastActiveTier()==='simple'`（当前仍 reasoning，RED）；
  - 用例 2（关闭回退 + 能力路由）：使用上述 router，`updateConfig({enabled:false})` 后 `resolve(RouteKey.CHAT,{message})` ⇒ tier medium 且 `getLastActiveTier()==='medium'`；重新启用并再次黏性命中置 simple 后 `resolve(RouteKey.IMAGE_GENERATE)` ⇒ tier medium 且 `getLastActiveTier()==='medium'`（当前陈旧，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `SmartRouter.ts`：
  - `fallbackToModelRouter`：创建 decision 后 `lastActiveTier = decision.tier;` 再 return；
  - `decide()` 黏性命中：返回 sticky 前 `lastActiveTier = sticky.tier;`；
  - `resolve()` 关闭分支：构造决策对象并赋 `lastActiveTier = decision.tier`（原返回内联对象）；
  - `resolve()` 能力路由分支：同样构造决策并赋 `lastActiveTier`。

### Task 3：验证与交付

- 运行新测试 + `smartRouterPhaseAndJudge`、`smartRouterJudgeWiring`、`smartRouterUpdateConfig`、`routerConfigUpdateValidation`、`sessionStickyRouting`、`resolveModelRoute`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #750`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖黏性命中、关闭回退、能力路由三条早返回路径与主决策基准。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 全局状态跨测试污染 | 每个断言前显式制造已知前值（reasoning/simple） |
| 关闭分支返回结构变化 | 保持 provider/model/tier/reason/fastPath 字段完全一致 |
| 阶段路线/主决策既有写入 | 保持不动 |

## 6. 明确不做

- 不改 `lastActiveTier` 初值/导出方式。
- 不改 `SessionRouterStore` / `TierResolver` 行为。
- 不改 `execute()` / `orchestrate()`。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #750）
- `SmartRouter.ts`：会话黏性命中、`decide()` 关闭回退（`fallbackToModelRouter`）、`resolve()` 关闭分支、`resolve()` 能力路由分支均在返回决策前写入 `lastActiveTier = decision.tier`；既有主决策与阶段偏好分支保持。
- 新增 `smartRouterActiveTier.test.ts`：按 reasoning → 黏性命中 simple → 关闭回退 medium → 再黏性 simple → 能力路由 medium 顺序断言 `getLastActiveTier()`。
- 验证：定向回归 **28 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/knowledge`、`tests/mcp`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
