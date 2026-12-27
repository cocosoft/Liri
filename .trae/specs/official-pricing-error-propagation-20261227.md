# 官方价格同步失败传播修复方案

- Issue: [#330](https://github.com/cocosoft/Liri/issues/330) `[bug] 官方价格同步失败被吞成 0：前端误报「已是最新」，错误无传播`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/config/official-pricing.ts`
  - `app/tests/ai/officialPricingFailure.test.ts`（新增）

## 1. 目标与根因

`applyOfficialPricing()` 外层 catch 记录 `handleError` 后 `return 0`，调用方拿到 0 当作「无变化」成功；校验失败/DB 写入异常无法到达 `handleSyncOfficialPricing` catch → 前端误报「已是最新」，启动阶段也无失败传播。

**成功标准**：`applyOfficialPricing()` 出错时在 `handleError` 后抛出原异常，调用方 `handleSyncOfficialPricing` 返回 500 可读错误、bootstrap catch 记录错误；正常路径返回值/行为不变。

## 2. 实施原则

- 仅改 `applyOfficialPricing` 外层 catch：两个分支统一 `throw err`；不改校验逻辑/同步 SQL/返回计数。
- 调用方已全部 try/catch（ModelAPI handler、bootstrap 异步步骤），不新增未捕获异常面。
- TDD：用 `spyOn(modelPricingService, 'upsertPricing')` 注入拒绝验证异常传播。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/officialPricingFailure.test.ts`：
  - 临时 `LIRI_DATA_DIR` 后动态导入（避免 env 在模块求值前未设置）`ModelPricingService` 单例与 `official-pricing`；
  - `await modelPricingService.initialize()`（保证已有 YAML 种子模型进入循环）；
  - `spyOn(modelPricingService, 'upsertPricing').mockRejectedValue(new Error('official sync boom'))`；
  - 调用 `applyOfficialPricing()`，断言 rejects 且 message 含 `official sync boom`；
  - finally 恢复 spy；afterAll 关闭/清理临时目录并恢复 env。
- 先运行确认失败（RED：当前返回 0 不 reject）。

### Task 2：实现

- `official-pricing.ts` 外层 catch：
  - `AppError` 分支：`await handleError(...); throw err;`
  - 其他异常分支：`await handleError(...); throw err;`
  （可合并为一个 catch 调用一次 handleError 后 throw；保持日志 action `applyOfficialPricing` 不变）。

### Task 3：验证与交付

- 运行新测试 + `official-pricing.test.ts` + `modelPricingUpsert.test.ts`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #330`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试注入真实失败路径，断言异常传播；既有 `validateOfficialPricing` 测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 启动期未捕获导致进程崩溃 | `modelRuntimeSteps.ts` 已 try/catch + handleError；测试文件也 catch |
| handler 重复 handleError | handler catch 现有逻辑；日志轻微重复可接受（错误可观测优先） |
| `applyOfficialPricing` 返回值语义 | 成功路径仍返回 `updated` 计数不变 |

## 6. 明确不做

- 不改前端 toast 逻辑（500 时自动走 catch `toastError`）。
- 不改 `validateOfficialPricing` 规则/数据表。
- 不改 `ModelPricingService` 同步循环。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #330）
- `official-pricing.ts`：`applyOfficialPricing()` 外层 catch 统一 `handleError` 后 `throw err`（校验 AppError 与未知异常均抛出），不再吞成 `return 0`。
- 新增 `officialPricingFailure.test.ts`：对 `ModelPricingService.getInstance()` 注入 `upsertPricing` reject，断言 `applyOfficialPricing()` reject（原返回 0 失败）。
- 验证：定向回归 **20 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（2 个 memory 测试）阻断，本次改动文件无类型报错。
