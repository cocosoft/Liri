# 投递重试队列跨进程互斥方案

- Issue: [#73](https://github.com/cocosoft/Liri/issues/73) `[bug] 多实例下投递重试队列可被并发处理导致重复投递`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

保证同一投递队列在任意时刻只有一个实例执行 `processDeliveries()`，避免 `pending` 查询与 `markProcessing` 之间的多实例竞态导致重复投递或 attempts/状态互相覆盖。

## 方案

### Task 1（TDD）：processDeliveries 跨进程单写者锁

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronDeliveryRetryLock.test.ts`

**Interfaces:**
- `DeliveryQueue.getDbPath(): string` 暴露队列 DB 路径。
- `CronScheduler.processDeliveries()`：
  - 按队列 `getDbPath()` 的 sha1 前 16 位生成锁名 `delivery-retry-<hash>`，复用 `createCronLock`；
  - `tryAcquire()` 失败直接返回 0，不调用 `processNext`；
  - 成功则 `try { return await processNext(...) } finally { lock.release() }`；
  - 假队列/旧对象无 `getDbPath` 时回退 `'memory'` 锁名。

**Steps:**
- [x] **Step 1: 写失败测试**：两个调度器共享同一假队列/DB 路径并发调用 `processDeliveries()`，首个进入后挂起；断言第二个返回 0 且 `processNext` 只被调用一次；释放首个后返回 1。
- [x] **Step 2: 验证失败**：新测试当前失败（第二个也进入处理，返回 1/调用 2 次）。
- [x] **Step 3: 最小实现**：`DeliveryQueue.getDbPath()`；`CronScheduler.processDeliveries` 加锁/释放。
- [x] **Step 4: 验证通过**：新测试 + 现有投递重试/cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 同队列并发 `processDeliveries` 只有一个实例执行，另一个返回 0；
- 锁在异常/正常路径都释放（后续调用仍可处理）；
- 旧/假队列无 `getDbPath` 仍可工作（共享内存锁名）；
- 现有投递重试与回写日志测试不回归。

## Review Focus

- 两个实例使用不同 `DeliveryQueue` 实例但相同 DB 路径 ⇒ 锁名一致；
- `processNext` 抛错时 `finally` 释放锁，不永久阻塞后续重试；
- `this.deliveryQueue` 为空时直接返回 0，不创建锁；
- 假队列无 `getDbPath` 时回退锁名且不因类型访问崩溃；
- 加锁范围只覆盖 `processNext`，不阻塞调度器 tick/其他队列操作。
