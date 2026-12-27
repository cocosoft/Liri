# 运行日志 nextRunAtMs 使用落库后下次运行时间方案

- Issue: [#428](https://github.com/cocosoft/Liri/issues/428) `[bug] 运行日志 nextRunAtMs 记录执行前旧计划时间`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

运行日志 `nextRunAtMs` 反映 `persistRunOutcome` 实际落库后的下次运行时间；成功推进、失败退避、完成/一次性（无下次运行）三类路径均准确。

## 方案

### Task 1（TDD）：persistRunOutcome 返回 nextRunAt 并透传日志

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronRunLogNextRunAt.test.ts`

**Interfaces：**
- `persistRunOutcome` 返回 `Promise<string | null>`：
  - 成功且 computeNextRun 得到未来时间 ⇒ 返回该 ISO 时间；
  - 成功但无下次（once/repeat 耗尽）⇒ 返回 null（completed 由 finishJobRun 清空 next_run_at）；
  - 失败达到禁用阈值 ⇒ 禁用后返回 null（保留既有不调用 updateNextRun 的契约）；
  - 失败未达阈值 ⇒ 返回退避时间或 computeNextRun 时间；无下次返回 null。
- `runJob` 保存返回值为 `nextRunAtAfter`，记录运行日志时用它计算 `nextRunAtMs`；无返回值不写 `nextRunAtMs`。

**Steps:**
- [x] **Step 1: 写失败测试**
  - interval 任务（anchorAt 固定）成功执行 ⇒ 日志 `nextRunAtMs` 等于 anchor 下一周期，不等于旧 `nextRunAt`；
  - once 任务执行完成 ⇒ 日志 `nextRunAtMs` 为 `undefined`。
- [x] **Step 2: 验证失败**：新测试当前失败（写入旧 `nextRunAt`）。
- [x] **Step 3: 最小实现**：返回并透传新的 nextRunAt；无下次运行时清空。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 周期任务成功 / 失败退避后日志 `nextRunAtMs` 等于新落库值；
- once/完成/自动禁用日志 `nextRunAtMs` 为 `undefined`；
- 手动 `runJobNow` 不改计划，日志仍用当前 `job.nextRunAt`；
- 现有 run log/scheduler 测试不回归。

## Review Focus

- 成功且 `computeNextRun` 返回 null 时返回 null（完成态由 finishJobRun 清理 next_run_at），日志无 nextRunAtMs；
- 失败退避时间与新计划都反映到日志；
- 自动禁用保持既有存储调用契约（不额外 updateNextRun），但日志无下次时间；
- 手动执行日志路径不受影响；
- `persistRunOutcome` 单调用点类型一致。
