# kernel TokenTracker 重启成本订阅恢复修复方案

- Issue: [#722](https://github.com/cocosoft/Liri/issues/722) `[bug][kernel] TokenTracker.stopTracking 取消 COST_RECORDED 订阅后 startTracking 不恢复，重启追踪丢失成本事件同步`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/TokenTracker.ts`
  - `packages/kernel/tests/TokenTracker.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| stopTracking 后再 startTracking 丢失 COST_RECORDED 同步 | stopTracking 取消两类订阅并置 trackingStarted=false；startTracking 仅重新订阅 TOKEN_USAGE，不恢复 costSubscription |
| 重启后 getUsage 数据停滞但 trackingStarted=true | 未记录「曾启用成本事件订阅」的偏好，无恢复依据 |

**成功标准**：调用过 `subscribeToCostEvents()`（或 `getTokenTracker()` 初始化）后，`stopTracking() → startTracking()` 恢复 COST_RECORDED 订阅并继续累计；未调用过 `subscribeToCostEvents()` 时 `startTracking()` 不额外订阅成本事件；stopTracking 仍完全停止两类订阅；重复 subscribeToCostEvents 幂等。

## 2. 实施原则

- 新增 `private costTrackingWanted = false;` 记录偏好；`subscribeToCostEvents()` 置 true 并幂等订阅；
- 抽取/复用 COST_RECORDED 回调逻辑；`startTracking()` 在订阅 TOKEN_USAGE 并置 `trackingStarted=true` 后，若 `costTrackingWanted` 则调用 `subscribeToCostEvents()` 恢复；
- 不改 `recordUsage` / `getUsage` / `resetSession` 语义。

## 3. 任务分解

### Task 1（RED）：新增重启恢复回归测试

新增 `packages/kernel/tests/TokenTracker.test.ts`：

1. `createTokenTracker()` + `startTracking()` + `subscribeToCostEvents()`，发布 `COST_RECORDED({inputTokens:10,outputTokens:5,sessionId:'tt-resume'})` ⇒ `getUsage('tt-resume').total === 15`；
2. `stopTracking()` 再 `startTracking()`，再发布 `COST_RECORDED({inputTokens:20,outputTokens:5})` ⇒ 期望 `total === 40`（修复前停留在 15）；
3. 测试结束 `stopTracking()` 清理全局 EventBus 订阅。

先运行 `cd packages/kernel && bun test tests/TokenTracker.test.ts` 确认 RED。

### Task 2（GREEN）：偏好标记 + 重启恢复订阅

修改 `TokenTracker.ts`：

- `subscribeToCostEvents()`：`this.costTrackingWanted = true; if (this.costSubscription) return; ...`
- `startTracking()` 末尾：`if (this.costTrackingWanted) this.subscribeToCostEvents();`

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #722`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 stop→start 后 COST_RECORDED 继续累计；
- 既有 EventBus / TokenTracker 无其他用例依赖（测试内使用独立实例并清理订阅）；
- 不改 getTokenTracker 单例初始化与 TOKEN_USAGE 订阅逻辑。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 仅调用 startTracking 未调用 subscribeToCostEvents 的实例 | costTrackingWanted=false，startTracking 不额外订阅，保持既有行为 |
| stopTracking 后再也不启动 | 订阅已取消，无监听器泄漏；偏好标记仅内存布尔 |
| 重复 subscribeToCostEvents | costSubscription 非空时直接返回，幂等 |

## 6. 明确不做

- 不新增独立 `unsubscribeFromCostEvents()` API；
- 不改 CostRecordedEvent 字段与 TokenUsagePayload 结构。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/TokenTracker.ts`：新增 `costTrackingWanted` 偏好标记，`startTracking()` 在已请求过成本订阅时通过 `subscribeToCostEvents()` 恢复 COST_RECORDED 监听。
- 回归测试（`packages/kernel/tests/TokenTracker.test.ts`）新增 1 例，覆盖 stop→start 后成本事件继续累计。
- 修复前 RED：重启后第二次 COST_RECORDED 未累计（total 仍为 15，期望 40）。
- 修复后验证：
  - `cd packages/kernel && bun test`：189 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
