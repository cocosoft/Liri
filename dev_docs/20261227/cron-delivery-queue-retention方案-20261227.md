# 投递重试队列 finished 记录保留期清理方案

- Issue: [#386](https://github.com/cocosoft/Liri/issues/386) `[enhancement] 投递重试队列 finished 记录缺少清理策略导致无限增长`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

为 `delivery_queue` 的 `completed` / `failed` 历史记录增加可配置保留期清理，避免长期增长；`pending` / `processing` 永不清理；清理失败不影响调度与投递。

## 方案

### Task 1（TDD）：finished 记录保留期清理

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronDeliveryQueueRetention.test.ts`

**Interfaces:**
- `DeliveryQueueConfig` 增加 `finishedRetentionMs: number`（默认 7 天）。
- schema 增加 `idx_delivery_finished_retention ON delivery_queue(status, updated_at)`。
- `DeliveryQueue.pruneFinished(nowMs = Date.now()): Promise<number>`：
  - cutoff = nowMs - finishedRetentionMs；
  - 删除 `status IN ('completed','failed') AND updated_at < cutoff`；
  - 返回 `this.changes ?? 0`。
- `CronScheduler.start()` 启动时调用一次清理（失败仅告警）；
- `CronScheduler.processDeliveries()` 在 `processed > 0` 后调用清理（失败仅告警）。

**Steps:**
- [x] **Step 1: 写失败测试**
  - queue 配置 `finishedRetentionMs: 1000`、`defaultMaxAttempts: 1`；
  - 构造过期 completed、过期 failed、pending；`pruneFinished(now + 2000)` 返回删除 2 且仅剩 pending；
  - 保留期内 completed 不删除（`pruneFinished(now)` 返回 0）。
- [x] **Step 2: 验证失败**：运行 `bun test app/tests/tasks/cron/cronDeliveryQueueRetention.test.ts`，新测试应失败（方法不存在）。
- [x] **Step 3: 最小实现**：配置/索引/`pruneFinished`；调度器启动与重试处理后调用清理并安全捕获失败。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 超过保留期的 `completed`/`failed` 被清理，删除条数准确；
- `pending`/`processing` 与保留期内记录不受影响；
- 默认保留期 7 天，可通过配置覆盖；
- 调度器清理失败只告警，不影响主流程；
- 现有投递重试/回执测试不回归。

## Review Focus

- `finishedRetentionMs = 0`/配置非法？保持正数语义并默认；避免清理当前记录；
- `pending`/`processing` 无论多旧都不删除；
- `pruneFinished` 的 `nowMs` 参数可测试、可注入；
- 调度器 `start()` 中清理捕获错误，不影响 retryTimer/timer 启动；
- `processDeliveries()` 加锁内做清理，不绕过跨进程单写者。
