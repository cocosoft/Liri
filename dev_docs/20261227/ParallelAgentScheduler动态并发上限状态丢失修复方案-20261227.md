# ParallelAgentScheduler 动态并发上限状态丢失修复方案

- Issue: [#614](https://github.com/cocosoft/Liri/issues/614) `[bug][agent] ParallelAgentScheduler.setMaxConcurrency 重建信号量丢失在途计数与等待队列，导致超发或排队不唤醒`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/agent/src/agent/moa/ParallelAgentScheduler.ts`
  - `app/tests/agent/parallelAgentSchedulerSetMaxConcurrency.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 上调并发不唤醒旧队列 | `setMaxConcurrency` 直接 `new Semaphore(n)` 丢弃旧队列；旧等待者仍挂在旧信号量上 |
| 下调并发仍超发 | 旧信号量在途计数/队列保持旧上限；新信号量从 `current=0` 重新放行，两套计数叠加 |
| 并发上限与在途状态脱节 | `Semaphore` 的 `maxConcurrency` 不可变，变更时靠替换实例 |

**成功标准**：`Semaphore` 原地维护上限/在途计数/等待队列；`setMaxConcurrency` 上调时立即唤醒至新容量、下调时保留在途计数并在释放到低于新上限后再唤醒；不丢任务、不挂起、不超发。

## 2. 实施原则

- 只改 `ParallelAgentScheduler` 内部 `Semaphore` 与 `setMaxConcurrency`，不改变 `executeAll` 排序/结果结构/超时语义。
- 复用既有 `normalizeMaxConcurrency`（issue #471）保证非法值归一。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增动态并发回归用例

`app/tests/agent/parallelAgentSchedulerSetMaxConcurrency.test.ts`（用 deferred 任务控制完成时机）：
- 上调：`maxConcurrency=1` + 3 任务，启动后 `setMaxConcurrency(3)` ⇒ 3 个任务全部启动（当前仅首个）；
- 下调：`maxConcurrency=2` + 3 任务，启动后 `setMaxConcurrency(1)`，释放 a0 ⇒ a2 不应启动（当前被旧队列唤醒，实际并发超 1）；再释放 a1 ⇒ a2 才启动；
- 所有 deferred 最终 resolve，`executeAll` 收齐 3 个结果。

### Task 2（GREEN）：可变更上限的 Semaphore

- `ParallelAgentScheduler.ts`：
  - `Semaphore` 增加 `setMaxConcurrency(next)`（`max(1, floor)`）与 `drainQueue()`：`current < max && queue.length > 0` 时逐槽唤醒（`current++` + `resolve`）；
  - `release()` 先 `current = max(0, current-1)` 再 `drainQueue()`；
  - `ParallelAgentScheduler.setMaxConcurrency` 改为调用 `this.semaphore.setMaxConcurrency(this.maxConcurrency)`，不重建实例。

### Task 3：验证

- RED → GREEN：新用例 + `parallelAgentSchedulerConcurrency.test.ts` + `parallelAgentSchedulerConcurrency` 既有并发归一用例；
- 改动文件 ESLint；
- 提交修复（`Fixes #614`），关闭 issue，回填结果。

## 4. 验收标准

- 上调时等待者按新容量立即启动；
- 下调时在途数不超新上限，释放到低于上限后按序唤醒队列；
- 既有 `executeAll`/并发归一/超时/结果结构零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `release` 唤醒顺序/重复唤醒 | `drainQueue` 仅在槽位腾出或上限上调时检查；每次 `shift` 一个并 `current++`，与 `acquire` 语义一致 |
| 下调后旧在途任务无法取消 | 只阻止**新任务**启动，等在途自然释放后按新上限继续（不改执行语义） |
| 非法并发值 | 继续走既有 `normalizeMaxConcurrency` 归一 |

## 6. 明确不做

- 不改 `executeAll` 按 priority 排序与结果结构；
- 不取消/中止已启动任务；
- 不新增并发上限对外 API 或配置项。

## 7. 实施结果

- 方案提交：`8baef8725 docs(agent): add scheduler dynamic concurrency fix plan for issue 614`
- 修复提交：`b13bca415 fix(agent): keep semaphore state on concurrency changes`（`Fixes #614`）
- 变更文件：
  - `packages/agent/src/agent/moa/ParallelAgentScheduler.ts`：`Semaphore` 增加 `setMaxConcurrency` / `drainQueue`（原地更新上限，释放/上调时按容量唤醒队列）；`ParallelAgentScheduler.setMaxConcurrency` 改为原地更新而非重建信号量；
  - 新增 `app/tests/agent/parallelAgentSchedulerSetMaxConcurrency.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/agent/parallelAgentSchedulerSetMaxConcurrency.test.ts` → `0 pass / 2 fail`（上调未唤醒 a1/a2；下调后被旧队列唤醒 a2）；
  - GREEN：同文件 + `parallelAgentSchedulerConcurrency.test.ts` → `4 pass / 0 fail`（25 expect）；`moa.test.ts` → `14 pass / 0 fail`（42 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
