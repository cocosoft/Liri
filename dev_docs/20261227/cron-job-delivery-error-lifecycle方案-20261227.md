# 任务 lastDeliveryError 生命周期修复方案

- Issue: [#577](https://github.com/cocosoft/Liri/issues/577) `[bug] 任务 lastDeliveryError 在手动失败时不写入、重试成功后不清除`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

`CronJob.lastDeliveryError` 与投递实际结果保持一致：自动/手动投递失败写入错误，重试成功清空错误，重试失败更新最新错误；回写失败仅告警，不影响投递/队列状态机。

## 方案

### Task 1（TDD）：updateDeliveryError 与调度器回写

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronJobDeliveryErrorLifecycle.test.ts`

**Interfaces：**
- `CronJobStore.updateDeliveryError(jobId: string, deliveryError: string | null): Promise<void>`：
  - `UPDATE cron_jobs SET last_delivery_error = ?, updated_at = ? WHERE id = ?`。
- `CronScheduler` 私有辅助 `updateJobDeliveryError(jobId, error | null)`：检查 store 方法存在性，捕获并 warn 所有异常。
- 调用点：
  - `recordManualRun` 投递 catch 设置 `deliveryError` 后写入错误；
  - `processDeliveries` 重试成功回写 `null`；重试 catch 回写最新错误（在重新抛出前）；
  - 自动 `recordManualRun`/`persistRunOutcome` 既有 markJobRun 逻辑不变。

**Steps:**
- [x] **Step 1: 写失败测试**
  - 自动执行首次投递失败（真实 store）⇒ `lastDeliveryError` 有首次错误；重试成功后 `lastDeliveryError` 清空；
  - 手动 `runJobNow` 投递失败 ⇒ `lastDeliveryError` 写入手动失败错误。
- [x] **Step 2: 验证失败**：新测试当前失败（手动为空/重试后残留）。
- [x] **Step 3: 最小实现**：store 方法 + 调度器回写辅助与调用点。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 自动投递失败写入错误、重试成功清空；
- 手动投递失败写入错误；
- 重试失败写入最新错误；
- 回写异常仅告警，不阻断投递/队列完成；
- 旧 store/假 store 无方法时安全跳过；
- cron 全量测试通过。

## Review Focus

- `last_delivery_error` NULL 读取归一为 undefined；
- 重试成功清空不影响 run log 的 `deliveryError` 清理；
- 写错误失败不覆盖原 dispatch 抛错；
- 手动执行 markJobRun 前置逻辑不变；
- 回写调用不重复写 `last_run_at`/`last_status`。
