# 凭据缺失同步注销旧 Provider 修复方案

- Issue: [#307](https://github.com/cocosoft/Liri/issues/307) `[bug] 凭据缺失跳过同步未注销旧运行时 Provider：失效旧密钥实例仍留在 Registry`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderSyncService.ts`
  - `app/tests/ai/providerSyncIdempotent.test.ts`（追加用例）

## 1. 目标与根因

`syncOneProvider` 在 `recordToConfig` 抛凭据缺失错误时直接返回 `{ok:false}`，不注销 Registry 中已有 `db:<uuid>` 旧实例（含旧密钥），也不清 fingerprints；凭据失效后旧实例继续可被命中。

**成功标准**：凭据缺失导致同步失败时，Registry 中对应旧实例被注销（含类型别名），指纹被清除；sync 返回数量不包含该 Provider；凭据恢复后下次同步可重新注册。

## 2. 实施原则

- 只改 `syncOneProvider` 凭据缺失 catch 分支：`providerRegistry.unregister(registryId)` + `syncedProviderFingerprints.delete(record.id)`；`unregister` 已自动清理类型别名/default 修复。
- TDD 先写 spyOn 测试（沿用 `providerSyncIdempotent.test.ts` 模式）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerSyncIdempotent.test.ts` 追加用例：
  - 随机 id/名称，记录 `apiKey:'sk-test-sync'`、`providerType:'openai'`，spy `initialize`/`listProviders` 返回该记录；
  - 首次 `syncDBProvidersToRegistry()` 断言返回 1 且 `providerRegistry.has('db:'+id) === true`；
  - 改记录为 `apiKey: CRED_STORED_MARKER`（凭据 store 无该 id）⇒ 再次 sync；
  - 断言返回 0 且 `providerRegistry.has('db:'+id) === false`；
  - finally 恢复 spy 并 `providerRegistry.unregister('db:'+id)` 清理。
- 先运行确认失败（RED：旧实例仍在）。

### Task 2：实现

- `ProviderSyncService.ts` `syncOneProvider` catch 分支（凭据缺失）在 return 前：
  ```ts
  providerRegistry.unregister(registryId);
  syncedProviderFingerprints.delete(record.id);
  ```
  （注意 `syncOneProvider` 在 `syncedProviderFingerprints` 声明之后？需确保可见性与声明顺序；必要时调整。）
- 可同时在 `unregisterProviderFromRegistry` 中清理 `syncedProviderFingerprints.delete(providerId)` 保持删除/注销一致（如范围小且安全）。
  - 若加入，需避免影响现有测试；仅清理指纹不影响行为。

### Task 3：验证与交付

- 运行 `providerSyncIdempotent.test.ts` + 相关 provider 回归、`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #307`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定凭据失效后旧实例被移除、sync 计数为 0；既有幂等/配置变更用例继续通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 凭据恢复后无法重新注册 | catch 中清除 `syncedProviderFingerprints`，下次同步重建 |
| 误注销其它 Provider | registryId 使用 `db:${record.id}` 精确键 |
| 声明顺序/TDZ | `providerRegistry` 顶部已导入；`syncedProviderFingerprints` 位于 syncOneProvider 之前（line 111），可直接访问 |

## 6. 明确不做

- 不改 `recordToConfig` / CredentialStore 行为。
- 不改停用 Provider 的同步列表语义（仅同步 active；另行评估）。
- 不改 ProviderRegistry 接口。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #307）
- `ProviderSyncService.syncOneProvider()` 凭据缺失 catch 分支：注销旧 `db:<uuid>` 实例（`providerRegistry.unregister(registryId)`）、清除 `syncedProviderFingerprints` 与 `dbToRegistry` 映射；`unregisterProviderFromRegistry` 同步清理指纹。
- `providerSyncIdempotent.test.ts` 追加用例：有效密钥同步注册成功 → 改占位标记且凭据缺失再次同步返回 0 且 Registry 不含旧实例。
- 验证：后端定向回归 **20 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（2 个 memory 测试与 `NpmDistributor.ts` 既有类型错误）阻断，本次改动文件无类型报错。
