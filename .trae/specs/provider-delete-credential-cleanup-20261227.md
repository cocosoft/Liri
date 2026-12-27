# 删除 Provider 清理凭据修复方案

- Issue: [#288](https://github.com/cocosoft/Liri/issues/288) `[bug] 删除 Provider 未清理 CredentialStore：凭据文件残留已删除供应商的 API Key`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderManager.ts`
  - `app/tests/ai/providerMutationAtomicity.test.ts`（追加用例）

## 1. 目标与根因

`ProviderManager.deleteProvider()` 只删 DB 行/级联停用模型/清理引用，未 `getCredentialStore().unset(id)` ⇒ 已删除供应商的密钥永久残留在凭据文件。

**成功标准**：删除成功路径清除该 id 的 `CredentialStore` 条目；删除失败/不存在路径不清理；不影响其他供应商凭据。

## 2. 实施原则

- 在 DB `DELETE` 成功之后调用 `getCredentialStore().unset(id)`（与 #192「副作用后置」顺序一致；删除已不可回滚，后续级联失败也不应留下凭据）。
- TDD 先写真实临时 DB + 独立租户凭据夹具用例。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerMutationAtomicity.test.ts` 追加用例：
  - `createProvider({ name:'Delete Cred', providerType:'openai', baseUrl:'https://example.invalid/v1', apiKey:'sk-delete-me' })`；
  - 断言 `getCredentialStore().get(id) === 'sk-delete-me'`；
  - `deleteProvider(id)` 返回 true；
  - 断言 `getCredentialStore().get(id)` 为 undefined 且 `list()` 不含 id；
  - 再 `deleteProvider(id)` 返回 false（且不影响既有其它凭据数量/内容）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderManager.deleteProvider()` 在 `await this.runAsync(DELETE ...)` 之后、`boundModels` 停用循环之前加入：
  ```ts
  getCredentialStore().unset(id);
  ```
  （`getCredentialStore` 已在该文件导入）。

### Task 3：验证与交付

- 运行 `providerMutationAtomicity.test.ts` + `providerCreateFields` / `providerManagerOwnerScope` / `providerCredentialMissing`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #288`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定删除成功后凭据清除、重复/不存在删除不误删。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 删除失败却清了凭据 | unset 在 DB DELETE 成功之后 |
| 清理他人凭据 | `getProvider(id)` 已按 owner_key 校验归属；仅属于当前 owner 的 id 才进入删除 |
| unset 落盘异常 | CredentialStore 内部处理错误不抛；与既有 set/unset 语义一致 |

## 6. 明确不做

- 不改 `CredentialStore` 实现/文件格式。
- 不改 `deleteProvider` 的级联停用/任务引用清理逻辑。
- 不自动清理历史已孤立凭据（无 DB 记录可关联，另行评估）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #288）
- `ProviderManager.deleteProvider()`：DB `DELETE` 成功后调用 `getCredentialStore().unset(id)`，删除供应商同时清除凭据文件条目；失败/不存在路径不提前清理。
- `providerMutationAtomicity.test.ts` 追加用例：创建带 key Provider → 删除成功 → 凭据 get undefined / list 不含 id → 重复删除 false。
- 验证：后端定向回归 **20 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/memory/memoryMaintenanceSummaryCache.test.ts:44` 的 `flushBatch` 类型错误）阻断，本次改动文件无类型报错。
