# 全部重试重置 attempts 方案

- Issue: [#827](https://github.com/cocosoft/Liri/issues/827) `[bug] DeliveryQueue.retryAllFailed 未重置 attempts/last_error，重试一次失败即再次永久失败`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`app/tests/tasks/cron/cronDeliveryRetryAllReset.test.ts`

## 目标

`retryAllFailed` 把 failed 记录重新置为 pending 时，与 `retryEntry` 一致地重置 `attempts=0`、`last_error=NULL`，使记录获得完整重试预算；只处理 status='failed' 行。

## 方案

### Task 1（TDD）：SQL 补 attempts=0, last_error=NULL

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Test: 新建 `app/tests/tasks/cron/cronDeliveryRetryAllReset.test.ts`

**行为：**
- `retryAllFailed` SQL：
  ```sql
  UPDATE delivery_queue
  SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
  WHERE status = 'failed'
  ```
- 返回值 changes 语义不变；pending/processing/completed 行不触碰。

**Steps:**
- [x] **Step 1: 写失败测试**：defaultMaxAttempts=2；enqueue 后 markFailed 两次至 failed(attempts=2)；retryAllFailed 返回 1；entry 为 pending/attempts=0/lastError=undefined；再次 processNext(false) 后为 pending/attempts=1 而非 failed。
- [x] **Step 2: 验证失败**：当前 attempts 仍为 2/lastError 残留，重试一次即 failed。
- [x] **Step 3: 最小实现**：SQL 补字段。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- retryAllFailed 后 failed 行变为 pending、attempts=0、lastError 清空、next_retry_at=now；
- 再次失败按 attempts=1 进入退避 pending（maxAttempts=2）；
- 只修改 failed 行，不影响其他状态行；
- 返回 changes 数量不变；
- cron 全量测试通过。

## Review Focus

- SQL 字段顺序/参数顺序与 [now, Date.now()] 保持；
- retryEntry 既有语义不变；
- 不给 completed/pending 行重置；
- 不改 markFailed 的 attempts+1 语义；
- retryAllFailed 仅通过 DeliveryQueue 公共方法验证。
