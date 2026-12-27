# 调度器实例锁去 TTL 方案

- Issue: [#916](https://github.com/cocosoft/Liri/issues/916) `[bug] CronScheduler 实例锁无续租 30s 后过期，长驻期间第二实例可顶替启动`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronSchedulerEnableLock.test.ts`

## 目标

同 identity 锁存在期间始终排他，不因运行时长超过 30s 被第二实例抢占；仅持锁调度器 `stop()` 释放锁后可重新获取。进程退出时进程内 registry 自然消失，无需 TTL。

## 方案

### Task 1（TDD）：acquireLock 不再按 TTL 过期

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: `app/tests/tasks/cron/cronSchedulerEnableLock.test.ts`（新增 31s 前进用例）

**行为：**
- `acquireLock(identity: string)`：
  - 若 `lockRegistry.has(identity)`（存在锁）⇒ 返回 `{ acquired:false, identity, acquiredAt: existing.acquiredAt }`；
  - 否则创建并写入 acquired=true；
  - 去除默认 30s TTL 比较与参数。
- 保持 #893 行为：start 获取失败早退；stop 仅在 `lock?.acquired` 时 releaseLock。

**Steps:**
- [x] **Step 1: 写失败测试**：s1 enableLock:true 启动后，mock Date.now 前移 31_000ms；s2 同 identity start；断言 s2 running=false/nextWakeAt=undefined；恢复 Date.now 并 stop 清理。
- [x] **Step 2: 验证失败**：当前 acquireLock 认为旧锁过期，s2 成功启动 running=true。
- [x] **Step 3: 最小实现**：去除 TTL 比较。
- [x] **Step 4: 验证通过**：实例锁测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 锁存在时无论经过多久（mock 31s）第二实例 start 直接返回不启动；
- s1 stop 后新实例可正常获取（释放路径不变）；
- #893 失败早退/误释放测试不回归；
- enableLock=false 路径不受影响；
- cron 全量测试通过。

## Review Focus

- 只改 acquireLock 过期判断，不改 releaseLock/registry 结构；
- SchedulerLock 返回结构保持 acquired/identity/acquiredAt；
- mock Date.now 在 finally 恢复，避免污染其他测试；
- 不引入心跳定时器（进程内锁由 stop 释放，崩溃随内存消失）。
