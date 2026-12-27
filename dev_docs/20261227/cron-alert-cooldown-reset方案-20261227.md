# 恢复成功重置告警冷却方案

- Issue: [#858](https://github.com/cocosoft/Liri/issues/858) `[bug] 任务恢复成功后未重置告警冷却，后续新失败在冷却期内不再告警`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronAlertCooldownReset.test.ts`

## 目标

任务执行成功后，除清零连续错误计数外，也重置该任务的告警冷却；之后形成新的连续失败计数并达到阈值时能再次告警。失败路径的节流保持不变。

## 方案

### Task 1（TDD）：成功分支调用 resetCooldown

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronAlertCooldownReset.test.ts`

**行为：**
- `persistRunOutcome` 成功分支：`await store.updateConsecutiveErrors(job.id, 0, 0, 0);` 之后调用 `this.alertService?.resetCooldown(job.id);`；
- 失败分支（含自动禁用/暂停期间失败）不重置；
- `pausedDuringRun` 成功时仍执行成功分支的重置（幂等，不影响暂停逻辑）。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store + CronAlertService(after=2, cooldownMs=1h)；连续失败 2 次→alerts=1；成功 1 次→再失败 2 次→alerts=2。
- [x] **Step 2: 验证失败**：当前 alerts 仍为 1（冷却未重置）。
- [x] **Step 3: 最小实现**：成功分支调用 resetCooldown。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 成功后连续失败计数与告警冷却同时重置；
- 同一失败 streak 内多次失败仍受 after/cooldown 节流（第 2 次触发，第 3 次不重复）；
- 失败→成功→失败→失败 能触发第二次告警；
- 无 alertService 安全跳过；
- cron 全量测试通过。

## Review Focus

- 仅在 result.success 分支调用，失败/自动禁用不重置；
- 放在连续错误清零之后、状态/nextRun 逻辑不影响；
- alertService 可空，使用可选链；
- 不改变 CronAlertService 内部冷却/阈值逻辑；
- 测试使用真实 store 驱动 prevErrorCount。
