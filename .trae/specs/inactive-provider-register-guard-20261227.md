# registerProviderFromDB 停用供应商守卫修复方案

- Issue: [#411](https://github.com/cocosoft/Liri/issues/411) `[bug] registerProviderFromDB 未检查 isActive：停用供应商被编辑/切换/创建路径重新注册进运行时`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderSyncService.ts`
  - `app/tests/ai/providerSyncIdempotent.test.ts`（追加用例）

## 1. 目标与根因

`registerProviderFromDB` 拿到 DB 记录即同步注册，不校验 `isActive`；编辑停用供应商 / 创建 `isActive:false` / 切换模型补注册都会把停用供应商重新加回 Registry。

**成功标准**：`registerProviderFromDB` 对 `isActive===false` 记录调用 `unregisterProviderFromRegistry` 清理残留实例与缓存并返回 `false`；active 记录保持既有同步行为。

## 2. 实施原则

- 在 `registerProviderFromDB` 取到 record 后尽早加守卫；复用 `unregisterProviderFromRegistry`（已清理 dbToRegistry/fingerprints/别名）。
- TDD：spy `getProvider` 返回停用记录 + 预注册残留实例，断言清理并返回 false。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/providerSyncIdempotent.test.ts` 追加用例：
  - 随机 id，record `{ id, name, providerType:'openai', baseUrl:'http://127.0.0.1:1', apiKey:'sk-test', isActive:false }`；
  - spy `getProviderManager().initialize`/`getProvider`（返回该 record）；
  - 预先 `providerRegistry.register({ id: 'db:'+id, displayName:'Stale' } as unknown as AIProvider)` 模拟残留实例；
  - 调用 `registerProviderFromDB(id)` ⇒ 期望 `false` 且 `providerRegistry.has('db:'+id) === false`；
  - finally 恢复 spy、`providerRegistry.unregister('db:'+id)` 清理。
- 先运行确认失败（RED：返回 true 且实例仍在）。

### Task 2：实现

- `ProviderSyncService.registerProviderFromDB`：
  ```ts
  const record = await providerManager.getProvider(providerId);
  if (!record) return false;
  if (!record.isActive) {
    unregisterProviderFromRegistry(providerId);
    return false;
  }
  if (!syncOneProvider(record)) return false;
  dbToRegistry.set(record.id, `db:${record.id}`);
  return true;
  ```
  （`unregisterProviderFromRegistry` 为同模块后置函数声明，运行时可用。）

### Task 3：验证与交付

- 运行 `providerSyncIdempotent.test.ts` + `providerCreateFields` / `providerMutationAtomicity` / provider 相关回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #411`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 新用例锁定停用记录返回 false + 残留实例清理；既有 active 同步/幂等/缺凭据清理用例继续通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误伤 active 供应商 | 仅 `record.isActive === false` 走清理分支；active 继续原逻辑 |
| 函数声明顺序/TDZ | `unregisterProviderFromRegistry` 是 function declaration（提升）且内部 const 模块已初始化后调用 |
| 清理时未初始化 registry? | providerRegistry 顶部导入单例，已在 initialize 后使用 |

## 6. 明确不做

- 不改 `syncDBProvidersToRegistry` 的 active 列表过滤。
- 不改 `handleListModels` 展示策略（停用供应商模型可见性另行评估）。
- 不改 `toggleProvider` 流程。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #411）
- `ProviderSyncService.registerProviderFromDB`：取到 record 后若 `record.isActive === false` ⇒ `unregisterProviderFromRegistry(providerId)` 清理残留实例/缓存并返回 false；active 记录继续原同步逻辑。
- `providerSyncIdempotent.test.ts` 追加用例：停用记录 + 预注册残留实例 ⇒ 返回 false 且 Registry 清理。
- 验证：定向回归 **19 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`src/entrypoints/mcp-memory.ts` 既有类型错误）阻断，本次改动文件无类型报错。
