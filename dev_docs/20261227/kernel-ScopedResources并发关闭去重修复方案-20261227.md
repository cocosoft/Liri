# kernel ScopedResources 并发关闭去重修复方案

- Issue: [#587](https://github.com/cocosoft/Liri/issues/587) `[bug][kernel] ScopedResources 并发关闭同一资源时缺少 in-flight 去重，closer 被重复调用并重复计入 closed`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/identity/scopedResources.ts`
  - `packages/kernel/tests/identity/scopedResources.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 并发关闭同一资源时 closer 被调用两次 | `closeMatching()` 在 `await entry.closer()` 之后才 `entries.delete(id)`，两个并发调用都从快照取到同一条目 |
| `closed` 计数重复 | 两个调用都执行 `closed += 1` |
| 二次关闭可能产生虚假失败/句柄重复释放 | 同一 closer 并发执行（如 SQLite 已关闭句柄再次 close） |

**成功标准**：同一登记条目在任一时刻最多被一个关闭流程执行 closer；并发第二调用跳过该条目，不重复计入 `closed`/`failed`；失败仍保留登记可重跑；成功摘除登记；`closeAll` 与按租户关闭并发时不重复关闭。

## 2. 实施原则

- 引入模块级 `closing: Set<string>` 作为 in-flight 占用标记；不改变 `entries` 登记语义与失败保留约定。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增并发关闭回归测试

在 `packages/kernel/tests/identity/scopedResources.test.ts` 新增 describe：

1. 注册异步 closer（受控 gate），并发调用两次 `closeScopedResourcesForTenant('sr-tenant')`；释放 gate 后断言：
   - `calls === 1`（closer 只执行一次）；
   - `r1.closed + r2.closed === 1`；
   - `scopedResourceCount() === 0`；
2. 既有按租户/失败重跑/dispose/closeAll 用例不回归。

先运行 `cd packages/kernel && bun test tests/identity/scopedResources.test.ts` 确认 RED。

### Task 2（GREEN）：in-flight 占用标记

修改 `scopedResources.ts`：

- 增加 `const closing = new Set<string>();`（`resetScopedResourcesForTest` 同步清空）；
- `closeMatching()` 遍历快照时：
  - `if (closing.has(id)) continue;`
  - `closing.add(id);`
  - `try { await entry.closer(); entries.delete(id); closed += 1; } catch (error) { failed.push(...); } finally { closing.delete(id); }`

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #587`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖并发去重与计数；
- 既有失败保留登记、dispose 幂等、closeAll、租户前缀隔离用例不回归；
- 不改动 `registerScopedResource` / 返回值类型与 closer 约定。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 并发第二调用立即返回 `closed:0,failed:[]` 而不等待进行中 closer | 首调用负责等待 closer 并回报 closed/failed；重复调用幂等跳过是期望语义（资源正在关闭中，不应重复操作/等待） |
| closer 失败与并发 dispose 交错 | 失败路径不改 `entries`（dispose 删除则保持删除；未删则保留登记可重跑） |
| 递归/重入 closeMatching（closer 内触发关闭） | 同 id 已在 `closing` 中会被跳过，避免递归重入二次 closer |

## 6. 明确不做

- 不引入关闭超时或全局锁（保持各条目独立关闭）；
- 不改 `closeAllScopedResources` 的谓词与返回结构。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/identity/scopedResources.ts`：新增 `closing` in-flight Set，`closeMatching()` 关闭前占用、finally 释放，并发调用跳过同 id。
- 回归测试（`packages/kernel/tests/identity/scopedResources.test.ts`）新增并发关闭用例。
- 修复前 RED：并发两次关闭时 closer `calls === 2` 且 `closed` 之和为 2。
- 修复后验证：
  - `cd packages/kernel && bun test`：176 pass / 0 fail（22 files）
  - `cd packages/kernel && bun run typecheck`：通过
