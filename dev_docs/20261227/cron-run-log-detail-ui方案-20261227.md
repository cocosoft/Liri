# 运行日志详情 scheduledAt 展示与投递状态本地化方案

- Issue: [#66](https://github.com/cocosoft/Liri/issues/66) `[enhancement] 运行日志详情展示 scheduledAt 并本地化投递状态`
- 日期：2026-12-27
- 关联文件：`client/src/components/Cron/RunLogDetailModal.tsx`、`client/src/i18n/locales/{zh,en}/settings.ts`

## 目标

运行日志详情同时展示计划时间（`scheduledAtMs`）与实际开始时间（`runAtMs`），投递状态以当前语言展示，未知状态安全回退原始值。

## 方案

### Task 1（TDD）：详情弹窗展示计划时间与投递状态本地化

**Files:**
- Modify: `client/src/components/Cron/RunLogDetailModal.tsx`
- Modify: `client/src/i18n/locales/zh/settings.ts`、`client/src/i18n/locales/en/settings.ts`
- Test: 新建 `client/src/tests/cronRunLogDetailModal.test.tsx`

**Interfaces:**
- 投递状态映射：`ok` → `cron.deliveryStatusOk`（Delivered）、`failed` → `cron.deliveryStatusFailed`（Failed）、`skipped` → `cron.deliveryStatusSkipped`（Skipped）、`pending` → `cron.deliveryStatusPending`（Pending），其他值原样返回。
- `entry.scheduledAtMs !== undefined` 时在时间区展示 `cron.scheduledAt`（Scheduled At）+ 本地化时间。

**Steps:**
- [x] **Step 1: 写失败测试**
  - 渲染 `RunLogDetailModal`，断言 `Scheduled At` 与计划时间显示；
  - `deliveryStatus='ok'` 显示 `Delivered`；`skipped` 显示 `Skipped`；未知状态显示原值。
- [x] **Step 2: 验证失败**：运行 `bun run test -- src/tests/cronRunLogDetailModal.test.tsx`，新断言失败。
- [x] **Step 3: 最小实现**：在时间字段区条件渲染 `scheduledAtMs`；投递状态改为映射函数；补齐 zh/en 文案。
- [x] **Step 4: 验证通过**：新测试 + client 类型检查 + cron 客户端相关测试。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 有 `scheduledAtMs` 时显示计划时间，无该字段时不渲染空行；
- 投递状态 `ok/failed/skipped/pending` 分别本地化，未知状态原样显示；
- zh/en 键集一致；
- 既有 CronExecutionHistory/cronPage/sessionCronIndicator 测试不回归。

## Review Focus

- 旧日志无 `scheduledAtMs`：不显示计划时间，布局不出现空标签；
- `deliveryStatus` 为空字符串/undefined：不渲染投递状态区（保持现状）；
- 未知投递状态（如历史自定义值）：回退原文，不显示空白；
- 中英文 locale 新键同名同步；
- `deliveryError` 仍作为失败详情展示，不被本地化文案覆盖。
