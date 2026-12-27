# 供应商创建凭据写入顺序修复方案

- Issue: [#199](https://github.com/cocosoft/Liri/issues/199) `[bug] 供应商创建失败仍写入凭据：createProvider 在 DB INSERT 前写 CredentialStore 留下孤立密钥`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderManager.ts`
  - `app/tests/ai/providerMutationAtomicity.test.ts`（追加用例）

## 1. 目标与根因

`ProviderManager.createProvider()` 在 DB INSERT 之前调用 `getCredentialStore().set(id, key)`；INSERT 失败时会留下无 DB 记录引用的孤立凭据。与 Issue #192 同源（副作用先于 DB 成功）。

**成功标准**：`createProvider()` INSERT 失败时 CredentialStore 不新增条目；成功路径凭据照常写入；`INVALID_API_KEY` 校验语义不变。

## 2. 实施原则

- 仅调整凭据写入时机；不改 `createProvider` 参数/ID 生成/返回结构/错误码。
- TDD：在现有 `providerMutationAtomicity.test.ts` 追加失败测试。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerMutationAtomicity.test.ts` 追加用例（沿用该文件临时 DB + 独立租户凭据夹具）：
  - 通过实例方法替换让 `manager.runAsync` 在本次调用 reject（模拟 INSERT 失败），调用 `createProvider({ name, providerType:'openai', baseUrl, apiKey:'sk-orphan' })`；
  - 断言 Promise reject，且 `as(() => getCredentialStore().list())` 不包含任何新增孤立条目（按 id 不可知，改为对比调用前后凭据列表长度/内容或断言无 `sk-orphan`？更直接：记录失败调用前后 list 长度相等；再用成功路径创建同一管理器验证凭据会写入）；
  - 恢复 `runAsync` 原实现（finally），避免污染用例。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderManager.createProvider()`：
  - 校验通过后暂存 `apiKeyValue = check.value`（不调用 store.set）；
  - 执行 INSERT；
  - INSERT 成功后若存在 `apiKeyValue` 再 `getCredentialStore().set(id, apiKeyValue)`。

### Task 3：验证与交付

- 运行 `providerMutationAtomicity.test.ts` + `providerManagerOwnerScope` / `providerSyncIdempotent` / `providerCredentialMissing`；`app` typecheck、改动文件 ESLint；提交修复（`Fixes #199`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 失败路径断言凭据列表无变化，成功路径断言凭据可读取；覆盖顺序修复。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 替换实例 runAsync 污染其它用例 | 用例内 try/finally 立即恢复原方法；使用独立临时 DB 实例 |
| 成功路径凭据写入失败 | `CredentialStore.set` 同步缓存 + 内部 handleError 落盘，与现状一致 |
| 校验错误路径 | 仍在 INSERT 前抛 `INVALID_API_KEY`，无 DB/凭据副作用 |

## 6. 明确不做

- 不改 `updateProvider`（#192 已修）。
- 不改 `CredentialStore` 文件格式/清理机制（历史孤儿密钥不自动清理）。
- 不改供应商创建接口/预设播种路径。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #199）
- `ProviderManager.createProvider()`：API Key 校验通过后暂存 `apiKeyValue`（不提前写 store），DB INSERT 成功后才 `getCredentialStore().set(id, apiKeyValue)`；INSERT 失败无孤立凭据。
- `providerMutationAtomicity.test.ts` 追加用例：替换 `runAsync` 模拟 INSERT 失败 ⇒ 调用 reject 且凭据列表数量不变；成功路径仍写凭据。
- 验证：供应商/凭据相关回归 **16 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
