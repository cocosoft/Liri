# kernel DependencyRegistry withdraw 重入幂等修复方案

- Issue: [#1005](https://github.com/cocosoft/Liri/issues/1005) `[bug][kernel] DependencyRegistry.withdraw 重入时重复通知并递归（先通知后移除导致同 key 仍存在）`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/DependencyRegistry.ts`
  - `packages/kernel/tests/DependencyRegistry.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 订阅者在 withdraw 回调内同步再次 withdraw 时重复收到 withdraw 通知 | `withdrawFor` 在 `values.delete` 前 publish，重入时存在性检查仍通过，再次 publish |
| 可形成无界同步递归（栈溢出风险） | 回调每次 withdraw 都再次进入 withdrawFor；EventBus 捕获错误后表现为重复错误日志/状态异常 |
| 违反 withdraw 幂等预停用语义 | 同一 key 撤销进行中未做重入守卫 |

**成功标准**：同一 key 撤销进行中再次 withdraw 为 no-op，订阅者只收到 1 次 withdraw 通知；首次通知时 `inject(key)` 仍可读到旧值（保持先通知后移除）；撤销完成后 key 被移除、size 正确、后续 withdraw 不再通知；正常 provide/inject/subscribe/realm 语义不变。

## 2. 实施原则

- 新增 `private withdrawing = new Set<string>();`；
- `withdrawFor()` 存在性检查之后：`if (this.withdrawing.has(encodedKey)) return;`；随后 `this.withdrawing.add(encodedKey)`；
- 发布 withdraw 后执行原有 `values.delete` / `warnedKeys.delete` 与日志，最后在 `finally` 中 `withdrawing.delete(encodedKey)`；
- 不改首次撤销的 payload/日志字段与事件总线。

## 3. 任务分解

### Task 1（RED）：新增重入回归测试

新增 `packages/kernel/tests/DependencyRegistry.test.ts`：

- `provide('k',1)`，订阅回调统计 withdraw 通知次数并在首次回调内同步 `withdraw('k')`，同时在回调内读取 `inject('k')`；
- 外部 `withdraw('k')` 后断言通知次数 `1`、回调内看到旧值 `1`、`size()===0`、`inject('k')===undefined`；
- 再调用一次 `withdraw('k')` 通知次数仍为 1。

先运行 `cd packages/kernel && bun test tests/DependencyRegistry.test.ts` 确认 RED。

### Task 2（GREEN）：增加 withdrawing 重入守卫

按实施原则修改 `withdrawFor()`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1005`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖重入重复通知、预停用旧值可见、最终移除与二次 withdraw 幂等；
- 既有 DependencyRegistry 无测试文件，本用例同时验证基本 provide/inject/withdraw 路径；
- 不改 realm 编码与 provide 通知逻辑。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 订阅者期望重入 withdraw 也收到第二次通知 | 幂等撤销应只通知一次；预停用消费一次即可，重复通知会触发重复清理/审计计数 |
| 撤销过程中 publish 抛错（EventBus 通常内部处理） | `finally` 清理 withdrawing 标记，避免 key 永久卡在撤销中；值移除保持原位置 |
| 不同 key 并发/嵌套撤销 | withdrawing 按 encodedKey 维度记录，不同 key 互不影响 |

## 6. 明确不做

- 不改 EventBus 同步 publish 机制；
- 不修改 `provideFor` 的 Object.is 跳过逻辑与 realm 隔离编码。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/DependencyRegistry.ts`：新增 `withdrawing` Set，withdrawFor 对同一 encodedKey 重入直接返回，finally 清除标记。
- 回归测试（`packages/kernel/tests/DependencyRegistry.test.ts`）新增 1 例，覆盖重入只通知一次且正常移除。
- 修复前 RED：withdrawNotifications 为 2（期望 1）。
- 修复后验证：
  - `cd packages/kernel && bun test`：207 pass / 0 fail（29 files）
  - `cd packages/kernel && bun run typecheck`：通过
