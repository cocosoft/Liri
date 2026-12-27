# 自动禁用状态收敛方案

- Issue: [#494](https://github.com/cocosoft/Liri/issues/494) `[bug] 连续失败自动禁用后任务仍停留在 scheduled 状态且保留旧 nextRunAt`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

连续失败达阈值时原子收敛为统一 paused 状态：`paused_at`/`paused_reason` 记录原因、`enabled=0`、`next_run_at=NULL`；调度器收尾不再按 running 覆盖为 scheduled，也不产生未命中告警。

## 方案

### Task 1（TDD）：disableJob 原子 paused + 调度器跳过 finalize

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronAutoDisableState.test.ts`

**Interfaces/行为：**
- `CronJobStore.disableJob(jobId, reason?)` SQL：
  - `state = paused`、`enabled = 0`、`paused_at = now`、`paused_reason = reason ?? '连续失败自动禁用'`、`next_run_at = NULL`、`last_error = COALESCE(last_error, '已自动禁用: reason')`、`updated_at = now`。
- `CronScheduler.persistRunOutcome`：
  - 自动禁用分支设置 `autoDisabled = true` / `nextRunAt = null` 并 emit 状态变更；
  - 函数末尾仅 `!autoDisabled` 时调用 `finalizeRunState`（避免 running→scheduled 覆盖）。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 CronJobStore 写入 running 作业，调用 `disableJob` 后读取断言 `state='paused'`、`enabled=false`、`nextRunAt=undefined`、`pausedReason` 含原因、`pausedAt` 已记录。
- [x] **Step 2: 验证失败**：当前 `state` 仍为 running 且残留 nextRunAt。
- [x] **Step 3: 最小实现**：`disableJob` SQL 收敛 + 调度器跳过 finalize/emit。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 自动禁用后任务可从 paused 状态正常 resume/re-enable；
- `pausedReason` 包含连续失败次数/上限原因；
- `nextRunAt` 清除；
- 失败未达阈值仍按退避/原调度；
- 现有 scheduler/state 测试不回归。

## Review Focus

- `disableJob` 写入 `last_error` 保持原 COALESCE 语义；
- `paused_at`/`updated_at` 使用同一时间戳；
- 自动禁用路径不调用 `finishJobRun`；
- `emitCalendarStateChange(paused)` 完成状态广播；
- 手动 pause 路径保持不变。
