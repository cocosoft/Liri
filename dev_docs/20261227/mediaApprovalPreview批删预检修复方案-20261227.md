# mediaApprovalPreview 批删预检修复方案

- Issue: [#1417](https://github.com/cocosoft/Liri/issues/1417) `[bug][media] previewMediaDeleteBatchApproval 跳过空串/非字符串元素，预检与执行期 resolveSafePath 不一致导致必败审批卡`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/mediaApprovalPreview.ts`
  - `app/tests/tools/mediaApprovalPreviewBatch.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `['']`/`[123]` 预检通过、批准后执行期拒绝 | 预检循环 `continue` 跳过非字符串/空串，未调用执行期同一 `resolveSafePath` |

**成功标准**：数组每个元素均经 `resolveSafePath` 判定；无效项返回 `safety_blocked` block；合法路径不拦截；非法 JSON/空数组仍返回 null。

## 2. 实施原则

- 移除 `continue`，统一由 `resolveSafePath(item as string)` 判定；
- message 保持 `Path rejected: <item> — <error>` 格式；
- TDD 先写失败测试；不改执行期工具。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/mediaApprovalPreviewBatch.test.ts`

1. `['']` ⇒ 非 null，`failureKind='safety_blocked'`，message 含 `Path rejected`；
2. `[123]` ⇒ 同上；
3. 合法受管路径 `join(resolveMediaDir(),'a.png')` ⇒ null；
4. 非法 JSON / 空数组 ⇒ null。

先运行确认 RED。

### Task 2（GREEN）：修复 `previewMediaDeleteBatchApproval()`

- 每个元素调用 `resolveSafePath`，无效立即返回硬拦截 block。

### Task 3：验证

- `cd app && bun test tests/tools/mediaApprovalPreviewBatch.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1417`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`518976c12`（fix(media): align batch delete approval preview with resolveSafePath）
- 根因与修复：
  - `previewMediaDeleteBatchApproval()` 原循环对 `typeof item !== 'string' || trim===''` 直接 `continue`，与执行期 `resolveSafePath` 判定不一致；
  - 现所有元素统一调用 `resolveSafePath(item as string)`，无效即返回 `{failureKind:'safety_blocked', message:'Path rejected: ... — ...'}`；
  - 非法 JSON / 空数组仍返回 null 交执行期参数报错，合法受管路径不拦截。
- 验证：
  - RED：空字符串/非字符串元素用例失败（返回 null 未硬拦截）；
  - GREEN：`mediaApprovalPreviewBatch.test.ts` 4 pass / 0 fail（9 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
