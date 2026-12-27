# 投递重试失败时同步最新错误到运行日志方案

- Issue: [#449](https://github.com/cocosoft/Liri/issues/449) `[bug] 投递重试失败后运行日志 deliveryError 未更新为最新错误`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronRunLogDeliveryRetrySync.test.ts`

## 目标

重试仍然失败时，运行日志的 `deliveryStatus` 保持 `failed`，`deliveryError` 更新为本次最新失败原因；成功路径继续回写 `ok` 并清空错误；回写失败不影响原投递重试/队列状态机。

## 方案

### Task 1（TDD）：processDeliveries 捕获派发错误并回写日志

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: `app/tests/tasks/cron/cronRunLogDeliveryRetrySync.test.ts`（新增失败重试用例）

**Steps:**
- [x] **Step 1: 写失败测试**：首次投递失败入队 → 第二次 `processDeliveries` 以 `second deliver failed` 抛错 → 断言运行日志 `deliveryStatus='failed'` 且 `deliveryError` 包含 `second deliver failed`。
- [x] **Step 2: 验证失败**：新用例当前失败（日志仍是首次错误）。
- [x] **Step 3: 最小实现**：`processDeliveries` handler 预先取得 `runLogEntryId`；捕获 `dispatchDeliveryWithSpan` 错误 → 回写 `updateDeliveryStatus(runLogEntryId,'failed',errorMessage)`（回写失败仅 warn）→ 重新抛出原错误，保持 `DeliveryQueue.markFailed` 的 pending/最终 failed 逻辑。
- [x] **Step 4: 验证通过**：重试回执同步测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 重试失败后日志 `deliveryError` 为最新错误，状态 `failed`；
- 重试成功仍回写 `ok` 并清空 `deliveryError`；
- 回写日志失败不阻断投递错误传播与队列重试/耗尽；
- 旧队列条目无 `runLogEntryId` 安全跳过；
- cron 全量测试通过。

## Review Focus

- 首次失败/第二次失败错误文案均正确更新；
- 捕获块必须重新抛出原错误，确保 `DeliveryQueue.markFailed` 仍递增 attempts；
- 回写失败不得掩盖原 dispatch 错误；
- 成功分支不回归；
- 旧队列无 entry id 不报错。
