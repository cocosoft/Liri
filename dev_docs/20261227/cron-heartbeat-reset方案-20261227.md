# 作业重新运行时重置 heartbeat_at 方案

- Issue: [#671](https://github.com/cocosoft/Liri/issues/671) `[bug] 重新运行的作业未重置 heartbeat_at，开工瞬间可能被判 stale 并误恢复`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronHeartbeatResetOnStart.test.ts`

## 目标

每次 `markJobRunning` 开始运行都把 `heartbeat_at` 重置为本次 runningAtMs，避免旧运行心跳导致刚启动任务被其他实例的 stale recovery 误恢复。

## 方案

### Task 1（TDD）：markJobRunning 同步写 heartbeat_at

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronHeartbeatResetOnStart.test.ts`

**变化：**
- `markJobRunning` SQL：
  - `state='running', running_at_ms=?, heartbeat_at=?, updated_at=?`
  - 参数 `[runningAtMs, runningAtMs, Date.now(), jobId]`；
  - 保留 `WHERE id=? AND state='scheduled'` CAS。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store 写 scheduled 作业，heartbeatAt=now-1h；调用 markJobRunning(now)；断言读取 heartbeatAt===now，且 `findRunningJobs(now - 5min)` 返回空。
- [x] **Step 2: 验证失败**：当前 heartbeatAt 仍为旧值，findRunningJobs 误包含该作业。
- [x] **Step 3: 最小实现**：SQL 同步写 heartbeat_at。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- markJobRunning 后 heartbeatAt === runningAtMs；
- 刚启动任务不被 findRunningJobs(staleBefore) 命中；
- 旧库无 heartbeat 列迁移/行读取不受影响；
- CAS 条件保持 running 只允许从 scheduled 进入；
- cron 全量测试通过。

## Review Focus

- `running_at_ms` 与 `heartbeat_at` 使用同一传入 runningAtMs，避免时间差；
- `WHERE state='scheduled'` 守卫保留；
- 不改变 updateHeartbeat 续租逻辑；
- 不改变 recovery 阈值/查询；
- 不影响 heartbeat 为空的历史数据 COALESCE 回退。
