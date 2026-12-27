# 供应商写操作事务顺序修复方案

- Issue: [#192](https://github.com/cocosoft/Liri/issues/192) `[bug] 供应商写操作事务顺序缺陷：409 仍写入新凭据、删除失败前已注销运行时 Provider`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderManager.ts`
  - `app/src/ai/api/ProviderAPI.ts`
  - `app/tests/ai/providerMutationAtomicity.test.ts`（新增）

## 1. 目标与根因

1. `ProviderManager.updateProvider()` 在 `expectedRevision` 乐观锁校验前就改 `CredentialStore`（`set`/`unset`）；stale write 409 后凭据已变而 DB 未变。
2. `ProviderAPI.handleDeleteProvider()` 在 DB 删除前先 `unregisterProviderFromRegistry`；删除失败/异常会提前移除仍在 DB 的运行时 Provider。

**成功标准**：凭据变更仅在 DB 更新成功后落盘；删除供应商仅在 DB 删除成功后注销运行时。

## 2. 实施原则

- 仅调整副作用顺序，不改 API 参数/错误码/成功路径语义。
- 不新增依赖；复用 `normalizeApiKey`、`getCredentialStore` 与既有错误码。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/providerMutationAtomicity.test.ts`：
  - 临时 `LIRI_DATA_DIR` + 独立租户 principal + 临时 DB 路径 `ProviderManager.getInstance(dbPath)`；
  - 创建 provider（`apiKey:'sk-old-key'`）→ 断言 scoped `CredentialStore.get(id)==='sk-old-key'`；
  - 用错误 `expectedRevision` 调 `updateProvider(id,{apiKey:'sk-new-key', expectedRevision: old.updatedAt - 1})` → 断言 reject code `PROVIDER_STALE_WRITE`，且 credential 仍为 `sk-old-key`；
  - 同样 stale 更新 `apiKey:null` → credential 仍存在；
  - 源码接线锁：`ProviderAPI.handleDeleteProvider` 中 `providerManager.deleteProvider(id)` 位置早于 `unregisterProviderFromRegistry(id)`。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderManager.updateProvider()`：
  - 校验 key 后只登记 `pendingCredential: { kind:'set', value } | { kind:'unset' }`，不立即写 store；
  - DB UPDATE + stale 校验成功后应用 `pendingCredential`；
  - `apiKey:''` / `undefined` 不产生 pending。
- `ProviderAPI.handleDeleteProvider()`：
  - 先取 disabledModels、执行 `providerManager.deleteProvider(id)`；`!ok` 返回 404；
  - 成功后再 `unregisterProviderFromRegistry(id)` + `notifyProvidersChanged` + 返回。

### Task 3：验证与交付

- 运行新测试 + provider 相关既有测试（`providerManagerOwnerScope` / `providerSyncIdempotent` / `providerCredentialMissing`）、`app` typecheck（若被并行改动阻断则记录）、改动文件 ESLint；提交修复（`Fixes #192`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 真实 DB + 凭据文件测试覆盖 409 stale 写/清两条路径，防止再次提前落盘。
- 源码接线测试锁定删除成功后才注销运行时。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| DB 更新成功但凭据写失败 | `CredentialStore.set/unset` 同步内存+落盘且内部 handleError；与现有实现一致，不引入新失败面 |
| stale write 后无任何副作用 | 校验、字段构建全在 DB 成功后应用，异常路径无 store 改动 |
| 删除成功但注销失败 | `unregisterProviderFromRegistry` 返回 boolean 无抛错；保持现有行为 |

## 6. 明确不做

- 不改 `createProvider` 的凭据顺序（另评估，非本次）。
- 不改凭据文件格式/校验规则。
- 不改供应商删除级联停用模型/清理任务分工逻辑。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #192）
- `ProviderManager.updateProvider()`：API Key 校验通过后只登记 `pendingCredential`（set/unset），DB UPDATE 与 `expectedRevision` stale 校验成功后才应用 `CredentialStore` 变更；stale 409/校验失败零凭据副作用。
- `ProviderAPI.handleDeleteProvider()`：移除 DB 删除前的 `unregisterProviderFromRegistry`，改为 `deleteProvider(id)` 成功后再注销运行时并广播事件；404/异常路径不再提前移除。
- 新增 `providerMutationAtomicity.test.ts`：真实临时 DB + 独立租户凭据覆盖 stale set/clear 不落盘，源码接线锁覆盖删除后注销顺序。
- 验证：供应商/凭据相关回归 **18 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
