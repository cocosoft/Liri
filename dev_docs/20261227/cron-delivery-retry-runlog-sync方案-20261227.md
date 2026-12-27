# 投递重试成功回写运行日志方案

- Issue: [#71](https://github.com/cocosoft/Liri/issues/71) `[bug] 投递重试成功后运行日志 deliveryStatus 仍停留在 failed`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`packages/tasks/src/tasks/cron/CronRunLog.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

投递首次失败入重试队列、后续重试成功时，运行日志对应条目从 `deliveryStatus='failed'` 更新为 `ok` 并清除 `deliveryError`，保持运行日志与投递队列最终状态一致。

## 方案

### Task 1（TDD）：重试队列关联运行日志条目并回写成功态

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Modify: `packages/tasks/src/tasks/cron/CronRunLog.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronRunLogDeliveryRetrySync.test.ts`

**Interfaces:**
- `DeliveryPayload` 新增可选 `runLogEntryId?: string`；`DeliveryQueue.enqueue(job, result, error?, runLogEntryId?)` 写入 payload（旧调用 3 参兼容）。
- `CronRunLog` 导出 `cronRunLogEntryId(jobId, startedAt): string`（`cron:<jobId>:<startedAt>`），`buildEntry` 复用同一函数。
- `CronRunLog.updateDeliveryStatus(entryId, status, deliveryError?)`：按 entry id 更新 `delivery_status`/`delivery_error`；`ok` 时清空 `deliveryError`。
- 调度器 `recordManualRun` 与 `runJobInner` 的 `enqueue` 传入本次运行 entry id；`processDeliveries` 重试成功后调用 `runLog.updateDeliveryStatus(entryId, 'ok')`。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 `CronRunLog` + `DeliveryQueue` + 调度器/假 store：首次投递失败 ⇒ 日志 `failed`；等待后 `processDeliveries()` 成功 ⇒ 日志变 `ok` 且 `deliveryError` 清除、队列 `completed=1`。
- [x] **Step 2: 验证失败**：新测试当前应失败（日志仍 `failed`）。
- [x] **Step 3: 最小实现**：payload 记录 entry id；新增 `cronRunLogEntryId`/`updateDeliveryStatus`；两处 `enqueue` 透传；`processDeliveries` 成功回写。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 重试成功 ⇒ 运行日志 `deliveryStatus='ok'` 且 `deliveryError` 清空；
- 重试仍失败 ⇒ 日志保持 `failed`；
- 旧队列条目无 `runLogEntryId` ⇒ 重试成功不报错、不误改其他日志；
- 回写失败不阻断投递成功/队列完成（记录告警）；
- 现有投递重试与回执测试不回归。

## Review Focus

- 首次失败后自动执行与手动执行的 entry id 与记录日志时一致；
- 重试成功回写失败不影响 `DeliveryQueue.markCompleted`（投递仍算成功）；
- 旧队列 payload 无 `runLogEntryId` 安全跳过；
- 已有 `deliveryError` 在成功回写后必须清除；最终失败保留失败状态；
- 队列 `completed` 统计与运行日志最终状态一致。
