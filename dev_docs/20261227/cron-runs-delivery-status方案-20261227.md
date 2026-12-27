# 定时任务运行日志 deliveryStatus 口径修复方案

- Issue: [#64](https://github.com/cocosoft/Liri/issues/64) `[bug] 定时任务运行日志 deliveryStatus 成功路径永远停留在 pending`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronRunLog.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`

## 目标

运行日志的 `deliveryStatus` 如实反映本次投递回执：成功 `ok`、失败 `failed`、跳过 `skipped`，不再让成功/跳过永远显示 `pending`。

## 根因

`CronRunLog.buildEntry` 固定写 `deliveryStatus: deliveryError ? 'failed' : 'pending'`；调度器自动执行与手动执行两条路径虽然知道是否尝试投递及是否成功，但没有传递状态，日志写入后也没有回写。

## 方案

### Task 1（TDD）：调度器显式传回执三态

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronRunLog.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronRunLogDeliveryStatus.test.ts`

**Interfaces:**
- `CronRunLog.buildEntry/recordRun` 末尾新增可选参数 `deliveryStatus?: string`；未传时保持旧回退 `deliveryError ? 'failed' : 'pending'`。
- 调度器：
  - 实际调用 `dispatchDelivery` 且成功 ⇒ `deliveryStatus = 'ok'`；
  - 投递抛错 ⇒ `deliveryStatus = 'failed'`，保留 `deliveryError`（仍可入重试队列）；
  - 影子模式 / `job.silent` / 未注入 `dispatchDelivery` ⇒ `deliveryStatus = 'skipped'`。
- 自动执行 `runJob` 与手动执行 `runJobNow` 两条路径都传实际状态。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 `CronRunLog` + 假 store，覆盖：
  - 自动执行投递成功 ⇒ 回读 `deliveryStatus === 'ok'`；
  - 自动执行投递失败 ⇒ `deliveryStatus === 'failed'` 且 `deliveryError` 有值；
  - 静默/未配置投递器 ⇒ `deliveryStatus === 'skipped'`；
  - 手动 `runJobNow` 投递成功 ⇒ `deliveryStatus === 'ok'`。
- [x] **Step 2: 验证失败**：新测试当前应失败（`pending`）。
- [x] **Step 3: 最小实现**：扩展 `buildEntry/recordRun` 参数并透传；调度器按实际投递分支设置状态。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 成功投递落库 `ok`；
- 失败投递落库 `failed` 且 `deliveryError` 保留；
- 静默/未注入投递器/影子模式落库 `skipped`；
- 手动执行同样正确；
- 直接调用 `recordRun` 未传状态时保持旧行为，旧日志无影响。

## Review Focus

- 投递成功后 `recordRun` 不再写 `pending`；
- 投递失败入 `deliveryQueue` 重试时仍记录首次尝试 `failed`（不误报 ok）；
- `shadowed` 模式即使存在投递器也不得标 `ok`；
- `job.silent` 即使存在投递器也不得标 `ok`；
- 手动 `runJobNow` 与自动 `runJob` 状态口径一致。
