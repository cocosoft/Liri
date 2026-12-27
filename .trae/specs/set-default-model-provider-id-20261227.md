# 设置默认模型 ProviderRegistry key 解析修复方案

- Issue: [#273](https://github.com/cocosoft/Liri/issues/273) `[bug] 设置默认模型未更新 ProviderRegistry：DB UUID 直接传给 setDefaultProvider 找不到 db:uuid 注册项`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/modelDefaultProviderLookup.test.ts`（新增）

## 1. 目标与根因

`handleSetDefaultModel` 将前端传入的 DB Provider UUID 直接传给 `providerRegistry.setDefaultProvider`，而 DB 同步 Provider 的注册 key 是 `db:<uuid>`；异常被静默 catch ⇒ 默认 Provider 未更新但接口返回成功。

**成功标准**：`PUT /v1/models/default` 能按 `getRegistryId` / `db:<uuid>` / 直接 id / `getByType` 四种方式解析出注册 key 并更新 `ProviderRegistry.setDefaultProvider`；未知 providerId 仍静默跳过。

## 2. 实施原则

- 抽出纯函数 `resolveDefaultProviderRegistryId(providerId, registry, getRegistryId?)` 供 handler 与单测共用；与 Issue #209 的注册表 key 口径一致。
- 不改变模型记录查找、CoreAPI/modelRouter 更新逻辑；不新增请求字段。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelDefaultProviderLookup.test.ts`（真实 `ProviderRegistry` 实例 + fake AIProvider）：
  - 注册 `db:provider-1`；`getRegistryId` 返回 `db:provider-1` 时 `resolveDefaultProviderRegistryId('provider-1', registry, fn)` 返回 `db:provider-1`；
  - 不传 `getRegistryId` 时通过 `db:<uuid>` 命中返回 `db:provider-1`；
  - 直接 id `openai` 注册后返回 `openai`；
  - `setProviderTypeAlias('ollama', 'db:provider-1')` 后传 `'ollama'` 返回 `db:provider-1`；
  - 未知 `missing` 返回 undefined。
- 先运行确认失败（导出缺失，RED）。

### Task 2：实现

- `ModelRuntimeAPI.ts`：
  ```ts
  export interface DefaultProviderRegistryLookup {
    has(id: string): boolean;
    getByType(providerType: string): AIProvider | undefined;
  }
  export function resolveDefaultProviderRegistryId(
    providerId: string,
    registry: DefaultProviderRegistryLookup,
    getRegistryId?: (dbProviderId: string) => string | undefined
  ): string | undefined {
    const mapped = getRegistryId?.(providerId);
    if (mapped && registry.has(mapped)) return mapped;
    const dbKey = `db:${providerId}`;
    if (registry.has(dbKey)) return dbKey;
    if (registry.has(providerId)) return providerId;
    const byType = registry.getByType(providerId);
    if (byType && registry.has(byType.id)) return byType.id;
    return undefined;
  }
  ```
- `handleSetDefaultModel`：
  - 动态 import `getRegistryId`（ProviderSyncService）；
  - `const registryId = resolveDefaultProviderRegistryId(providerId, providerRegistry, getRegistryId);`
  - `if (registryId) providerRegistry.setDefaultProvider(registryId);`（保留 try/catch 容错）。

### Task 3：验证与交付

- 运行新测试 + 相关 API/contract 回归、`app` typecheck、改动文件 ESLint；提交修复（`Fixes #273`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 真实 ProviderRegistry 覆盖四条解析路径与未知回退。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `getRegistryId` 未同步返回 undefined | 继续尝试 `db:<uuid>` / 直接 id / 类型别名 |
| unknown provider 影响主流程 | 返回 undefined 跳过，与现有行为一致 |
| 类型结构不匹配 | ProviderRegistry 结构满足 `has`/`getByType`，交由 typecheck 验证 |

## 6. 明确不做

- 不改前端 prompt/空 modelId 清除行为（另有语义待评估）。
- 不改 `ProviderRegistry.setDefaultProvider`。
- 不改 `handleSwitchModel`（已正确使用 `getRegistryId`）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #273）
- `ModelRuntimeAPI.ts`：导出 `resolveDefaultProviderRegistryId(providerId, registry, getRegistryId?)`，按 `getRegistryId` / `db:<uuid>` / 直接 id / `getByType` 四级解析注册 key；`handleSetDefaultModel` 解析后再 `setDefaultProvider`，未知 providerId 仍跳过。
- 新增 `modelDefaultProviderLookup.test.ts`（真实 `ProviderRegistry`）覆盖四条解析路径与未知回退。
- 验证：相关定向回归 **21 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/memory/memoryMaintenanceSummaryCache.test.ts`、`tests/tools/AgentTool/agentRoleLedger.test.ts` 共 5 处既有类型错误）阻断，本次改动文件无类型报错。
