# 调度器实例锁获取失败收敛方案

- Issue: [#893](https://github.com/cocosoft/Liri/issues/893) `[bug] CronScheduler enableLock 获取失败仍启动执行，stop 还会误释放他人锁`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronSchedulerEnableLock.test.ts`

## 目标

`enableLock=true` 时，未获取到进程内实例锁的调度器不得启动恢复/追赶/定时器，`running=false`、`nextWakeAt` 未设置；`stop()` 只释放自己实际获取的锁，不误删他人锁。

## 方案

### Task 1（TDD）：start 早退 + stop 判断 acquired

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronSchedulerEnableLock.test.ts`

**行为：**
- `start()`：
  - `this.lock = acquireLock(identity)`；
  - 若 `!this.lock.acquired`：warn 日志、`this.lock = null`、`this.running = false`、`return`（不进入 recover/catchUp/refresh/timer）。
- `stop()`：
  - `if (this.lock?.acquired) releaseLock(this.config.lockIdentity); this.lock = null;`（未获取锁时不释放他人锁）。
- enableLock=false 行为不变。

**Steps:**
- [x] **Step 1: 写失败测试**：fake store，两个同 lockIdentity 且 enableLock:true 的 scheduler 依次 start；断言 s2.running=false、s2.nextWakeAt=undefined；s2.stop 后 s3 start 仍 running=false（s1 仍持锁）；finally 全部 stop。
- [x] **Step 2: 验证失败**：当前 s2 启动成功 running=true 且有 nextWakeAt。
- [x] **Step 3: 最小实现**：start 获取失败早退 + stop? 条件释放。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 锁被占用时第二个 scheduler start 直接返回，不置 running、不启动定时器；
- 第二个 scheduler stop 不删除第一个的锁，第三个仍无法获取；
- 第一个 scheduler stop 后锁释放，新 scheduler 可正常启动（可附加验证）；
- enableLock=false 路径不回归；
- cron 全量测试通过。

## Review Focus

- 获取失败应在 `running=false` 后再 return，start 后续日志不输出“已启动”；
- `this.lock=null` 避免 stop 误释放；
- stop 条件使用 `this.lock?.acquired`；
- 不修改 acquireLock TTL/registry 实现；
- 测试使用唯一 lockIdentity 避免跨测试污染。
