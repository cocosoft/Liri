# 投递队列入队 ID 唯一性方案

- Issue: [#875](https://github.com/cocosoft/Liri/issues/875) `[bug] DeliveryQueue.enqueue 同任务同毫秒入队主键冲突导致投递结果丢失`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/DeliveryQueue.ts`、`app/tests/tasks/cron/cronDeliveryQueueIdCollision.test.ts`

## 目标

同一任务在同一毫秒多次入队时生成不同主键，全部入队成功，避免 PK 冲突导致后一次投递结果丢失。

## 方案

### Task 1（TDD）：ID 增加随机后缀

**Files:**
- Modify: `packages/tasks/src/tasks/cron/DeliveryQueue.ts`
- Test: 新建 `app/tests/tasks/cron/cronDeliveryQueueIdCollision.test.ts`

**行为：**
- `enqueue` ID 格式：`del-${job.id}-${Date.now()}-${随机后缀}`（6 位 base36/随机字符，避免同毫秒碰撞）；
- 其余 payload/status/next_retry_at 写入与返回值语义不变。

**Steps:**
- [x] **Step 1: 写失败测试**：冻结 `Date.now` 固定值；连续 enqueue 同一 job 两次；断言两次均成功、ID 不相同、`getEntriesByJobId` 返回 2 条；恢复 Date.now 并 close。
- [x] **Step 2: 验证失败**：当前第二次 enqueue 因 `del-${job.id}-${Date.now()}` 重复主键 reject。
- [x] **Step 3: 最小实现**：ID 加随机后缀。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 同 job 同毫秒两次 enqueue 均成功且 id 唯一；
- 同一 payload/result 正常存储为两条 pending 记录；
- 既有投递重试/清理/租户清除测试不回归；
- 返回 id 仍可用于 getEntry/processNext。

## Review Focus

- 随机后缀使用简单 base36 随机数足够避免测试/运行碰撞；
- 不修改 payload、attempts、时间字段；
- 保持 ID 前缀 `del-${job.id}-` 便于排查；
- 测试需在 finally 恢复 Date.now；
- 不引入外部依赖。
