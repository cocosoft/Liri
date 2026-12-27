# FallbackChain 总超时预算修复方案

- Issue: [#953](https://github.com/cocosoft/Liri/issues/953) `[bug] FallbackChain timeoutMs 按单个供应商重复计时，回退链总超时预算不生效`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/FallbackChain.ts`
  - `app/tests/ai/fallbackChainTimeoutBudget.test.ts`（新增）

## 1. 目标与根因

`FallbackChainOptions.timeoutMs` 注释为「整个回退链超时」，但实现每轮循环新建 `setTimeout(..., timeoutMs)`，总耗时最坏 `N × timeoutMs`，预算耗尽后仍继续尝试后续供应商。

**成功标准**：
- 共享 deadline = 开始时间 + timeoutMs；每轮计算 remaining，`<= 0` 则记录超时错误并 break，不启动后续供应商；否则定时器使用 remaining；
- 单 fallback 超时仍通过 AbortSignal 通知 execute 并抛 AggregateError；
- 失败路径定时器清理/空 fallbacks 立即抛错行为不变。

## 2. 实施原则

- 最小改动现有循环；错误信息明确包含总超时；TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/fallbackChainTimeoutBudget.test.ts`：
  - 用例 1：两个挂起 fallback（execute 等待 signal abort 后 reject），`timeoutMs: 20`；断言抛 AggregateError 且 `attempted` 只有 `['m1']`（当前实现会尝试 m2，RED）；
  - 用例 2：单 fallback 挂起，收到 AbortSignal 且抛 AggregateError（保证 #607 行为不变）。
- 先运行确认失败（RED）。

### Task 2：实现

- `FallbackChain.ts`：
  - 循环前 `const deadline = Date.now() + timeoutMs;`
  - 每轮：
    ```ts
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      errors.push(new Error(`FallbackChain: 超过回退链总超时 ${timeoutMs}ms`));
      break;
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), remaining);
    ```
  - 其余逻辑（catch、handleError、logger.warning、finally clearTimeout、AggregateError）保持不变。

### Task 3：验证与交付

- 运行 `fallbackChainTimeoutBudget` + `tierResolverFallbackAndChain`、`retryPolicy`、`smartRouterActiveTier`、`smartRouterPhaseAndJudge`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #953`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定预算耗尽不再启动新供应商、单 fallback AbortSignal 行为；既有超时/清理测试回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 定时器提前/延迟触发导致 remaining 边界 | `remaining <= 0` 时直接 break；正数时使用实际剩余预算 |
| 超时错误未进入 AggregateError | break 前 push Error 到 errors，最终 AggregateError 包含 |
| 正常快失败路径 | 每项实际耗时远小于 timeoutMs，剩余预算充足行为不变 |
| 空 fallbacks | 现有提前抛错逻辑保留 |

## 6. 明确不做

- 不改 FallbackChainOptions/返回值接口。
- 不改 SmartRouter/RetryPolicy 的回退编排顺序。
- 不新增可配置每项超时字段。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #953）
- `FallbackChain.ts`：循环前设置共享 `deadline = Date.now() + timeoutMs`；每轮计算 `remaining = deadline - Date.now()`，`<=0` 时记录 `FallbackChain: 超过回退链总超时 ${timeoutMs}ms` 并 break；否则以 remaining 设置 abort timer；保留 catch/finally/AggregateError 行为。
- 新增 `fallbackChainTimeoutBudget.test.ts`：两供应商挂起场景断言只尝试第一个（预算耗尽不启动后续）；单 fallback AbortSignal 回归。
- 验证：智能路由定向回归 **27 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
