# 损坏锁文件清理恢复方案

- Issue: [#846](https://github.com/cocosoft/Liri/issues/846) `[bug] CrossProcessLock 遇到空/损坏锁文件不清理，作业锁永久无法获取`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/CrossProcessLock.ts`、`app/tests/tasks/cron/cronCrossProcessLockCorrupt.test.ts`

## 目标

锁文件为空或内容无法解析出 PID（进程在 open/write 之间崩溃或被破坏）时，视为过期并删除文件，使本次 `tryAcquire` 可继续原子创建获取锁；正常由活进程持有的锁不受影响。

## 方案

### Task 1（TDD）：storedPid === null 时 forceClean

**Files:**
- Modify: `packages/tasks/src/tasks/CrossProcessLock.ts`
- Test: 新建 `app/tests/tasks/cron/cronCrossProcessLockCorrupt.test.ts`

**行为：**
- `checkAndCleanExpired()`：
  - `const storedPid = this.readLockPid();`
  - 若 `storedPid === null`：`this.forceClean(); return true;`
  - 其余 PID 存活/TTL 逻辑不变。
- `readLockPid` 保持解析数字（可选严格）；本次最小修复只补清理。

**Steps:**
- [x] **Step 1: 写失败测试**：通过 `createCronLock(uniqueName)` 取得实例 lockPath，写入空字符串/非法内容；调用 `tryAcquire()` 断言 true（清理后成功获取），`release()` 后文件不存在。
- [x] **Step 2: 验证失败**：当前 storedPid null 返回过期但不删除，tryAcquire 因 EEXIST 返回 false。
- [x] **Step 3: 最小实现**：null 分支调用 forceClean。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 空/损坏锁文件被删除，当次 tryAcquire 成功并正常写入 PID；
- 活进程持有锁（PID 存活）仍返回 false，不误删；
- 过期 dead PID 清理逻辑保持；
- release 仅删自己 PID 锁文件语义保持；
- cron 全量测试通过。

## Review Focus

- 仅 null 分支增加 forceClean，不改变 forceClean 实现；
- `tryAcquire` 已有 existsSync → checkAndCleanExpired 流程在清理后可继续 openSync('wx')；
- 测试清理临时锁文件避免残留；
- 不改变心跳/TTL/重入语义；
- 捕获 forceClean 内部错误继续返回 true（原语义）。
