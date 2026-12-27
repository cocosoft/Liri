# tick 异常后仍重调度定时器方案

- Issue: [#1203](https://github.com/cocosoft/Liri/issues/1203) `[bug] 调度器 tick 抛异常后主定时器不再 reschedule，running 实例永久停摆`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronTimerTickFailure.test.ts`

## 目标

主定时器 tick 抛出未捕获异常时，只要 scheduler 仍 running，仍计算下次唤醒并 reschedule，不让 running 实例停止调度。

## 方案

### Task 1（TDD）：timer 回调 try/finally 重调度

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronTimerTickFailure.test.ts`

**行为：**
- `start()` 中 timer 回调由顺序执行改为：
```ts
this.timer.start(async () => {
  try {
    await this.tick();
  } finally {
    if (this.running) {
      const nextMs = await this.computeNextWakeTime();
      this.timer.reschedule(nextMs);
    }
  }
});
```
- tick 错误仍向上传给 CronTimer 的 catch 记录（不吞）；reschedule 结果即使 undefined 也会安排最长 60s 唤醒（CronTimer 既有语义）。
- stop 后 running=false，finally 不 reschedule。

**Steps:**
- [x] **Step 1: 写失败测试**：fake store 启动调度器后替换 tick 为抛错；等待约 1.15s（首个 tick 周期）后断言 getStatus().nextWakeAt 是 number；finally stop。
- [x] **Step 2: 验证失败**：当前 tick 抛错后不会 reschedule，nextWakeAt 为 undefined/定时器 inactive。
- [x] **Step 3: 最小实现**：timer 回调 try/finally。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- tick reject 后 running=true 时仍 reschedule（nextWakeAt 有值）；
- 正常 tick 行为/tick 内 catch 语义不变；
- stop 后 tick 完成不再 reschedule（if running 检查）；
- 测试清理 scheduler.stop，避免遗留 timer；
- cron 全量测试通过。

## Review Focus

- try/finally 不吞 tick 错误，CronTimer catch 仍可记录；
- computeNextWakeTime 自身 catch 返回 undefined → reschedule 走 60s 保底；
- 只改 timer 回调，不改 CronTimer 类；
- 测试替换 tick 后需恢复/停止，避免影响其他测试；
- 等待时间稍大于 1000ms 保证首个 tick 触发。
