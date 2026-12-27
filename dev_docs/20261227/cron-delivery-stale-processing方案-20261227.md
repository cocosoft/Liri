# 投递队列 stale processing 占位恢复方案

- Issue: [#502](https://github.com/cocosoft/Liri/issues/502) `[bug] 投递队列 processing 占位崩溃后永久卡住且不会被重试`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

进程崩溃/强杀遗留的 `delivery_queue.status='processing'` 占位可在保留期后自动恢复：未达最大尝试次数回到 pending 并按退避重试，达到上限转 failed；恢复失败仅告警不阻断调度器主流程。

## 方案

### Task 1（TDD）：recoverStaleProcessing + 调度器调用

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronDeliveryStaleProcessing.test.ts`

**Interfaces：**
- `DeliveryQueueConfig` 增加 `processingStaleMs`（默认 5 分钟）。
- `DeliveryQueue.recoverStaleProcessing(nowMs = Date.now()): Promise<number>`：
  - cutoff = nowMs - processingStaleMs（非法配置回退默认）；
  - 查询 `status='processing' AND updated_at < cutoff` 的 id；
  - 对每条调用 `markFailed(id, 'processing timeout')`（attempts+1；未达上限 pending+退避；达上限 failed）；
  - 返回恢复条数。
- `CronScheduler.start()` 在 deliveryQueue 创建 retryTimer 前调用恢复；
- `CronScheduler.processDeliveries()` 在跨进程锁内、`processNext` 前调用恢复（失败仅告警）。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 DeliveryQueue，`defaultMaxAttempts: 2`、`processingStaleMs: 1000`；enqueue → markProcessing；`recoverStaleProcessing(Date.now()+2000)` 返回 1，记录转 pending/attempts=1/lastError 含 processing timeout；再次 markProcessing + recover → attempts=2 转 failed。
- [x] **Step 2: 验证失败**：新测试当前失败（方法不存在）。
- [x] **Step 3: 最小实现**：配置/恢复方法；调度器启动与 processDeliveries 调用。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 超时 processing 恢复后 attempts 递增，未耗尽回到 pending，耗尽转 failed；
- 未超时 processing 不恢复；
- pending/其他状态不受影响；
- 恢复失败仅告警，不影响 retryTimer/processNext；
- 现有投递重试/清理/锁测试不回归。

## Review Focus

- `nowMs` 可注入用于测试超时；
- 非法 `processingStaleMs` 回退默认值；
- 恢复调用发生在 processDeliveries 锁内，避免多实例重复恢复；
- 恢复失败的异常不阻断正常 queue 处理；
- 恢复后 `lastError` 可追溯到 processing timeout。
