# 模型→Provider 精确映射修复方案

- Issue: [#387](https://github.com/cocosoft/Liri/issues/387) `[bug] 同类型多 Provider 时模型映射只存 providerType：getByModel/能力探测命中错误 Provider`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/providers/ProviderRegistry.ts`
  - `app/src/ai/providers/ProviderSyncService.ts`
  - `app/src/ai/services/ModelCapabilityProbe.ts`
  - `app/tests/ai/providerExactModelMapping.test.ts`（新增）

## 1. 目标与根因

模型→Provider 映射仅存 providerType；同类型多实例时 `getByType`/别名指向最后同步实例 ⇒ 强绑定模型 `getByModel` 路由到错误 Provider；绑定 Provider 未注册时还会误回退同类型其他实例。

**成功标准**：
- UUID 强绑定模型在 `ProviderRegistry.modelToRegistryId` 中存在精确 `db:<uuid>` 映射；
- `getByModel` 优先精确映射：已注册返回该实例，精确映射命中但未注册返回 `undefined`（不回退同类型其他实例）；
- 无精确映射（松绑定 providerType）保持原别名回退；
- `resolveModelToProviderId` 仍返回 providerType（兼容既有调用方）；
- `resolveProbeProvider` 优先 `getByModel(modelId)`，回退 `getByType`。

## 2. 实施原则

- 只新增精确映射字段/方法，不改变现有 `resolveModelToProviderId` 语义；旧数据/松绑定兼容。
- TDD：真实 `ProviderRegistry` 行为测试 + probe 测试 + 源码接线测试先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/providerExactModelMapping.test.ts`：
  1. 真实 registry 注册 `db:p1` / `db:p2`，`setProviderTypeAlias('custom','db:p2')`，`setModelMappings(new Map([['shared-model','custom']]))` ⇒ 旧行为 `getByModel('shared-model') === p2`；调用 `setModelRegistryMappings(new Map([['shared-model','db:p1']]))` ⇒ `getByModel('shared-model') === p1`；
  2. 精确映射 `lost-model → db:gone`（未注册）⇒ `getByModel('lost-model') === undefined`（不能回退到 p2）；
  3. `resolveProbeProvider`：fake registry `resolveModelToProviderId→'custom'`、`getByType→p2`、`getByModel→p1` ⇒ 返回 p1（无 getByModel 时回退 getByType 仍工作）；
  4. 源码接线：`ProviderSyncService.ts` 的 `syncModelToProviderMappings` 包含 `setModelRegistryMappings(` 与 `registryIdById`（或等价精确写入）；`ProviderRegistry` 包含 `modelToRegistryId`。
- 先运行确认失败（方法缺失/返回 p2，RED）。

### Task 2：实现

- `ProviderRegistry.ts`：
  - 字段 `private modelToRegistryId: Map<string,string> = new Map();`
  - `setModelRegistryMappings(mappings: Map<string,string>): void { this.modelToRegistryId = mappings; }`
  - `getByModel(model)`：
    ```ts
    const key = model.toLowerCase();
    const exactId = this.modelToRegistryId.get(key);
    if (exactId) {
      return this.providers.get(exactId); // 命中但未注册 ⇒ undefined，不回退同类型其他实例
    }
    const providerType = this.modelToProviderType.get(key);
    ...原逻辑...
    ```
  - `clear()` 清空 `modelToRegistryId`。
- `ProviderSyncService.syncModelToProviderMappings()`：
  - 新增 `const registryIdById = new Map<string,string>();`
  - 对 `providerRecords` 填 `registryIdById.set(p.id, 'db:' + p.id)`；
  - 遍历模型：`const registryId = registryIdById.get(m.providerId); if (registryId) modelRegistryMappings.set(m.modelId.toLowerCase(), registryId);`
  - 末尾 `providerRegistry.setModelRegistryMappings(modelRegistryMappings);`
- `ModelCapabilityProbe.ts`：
  - `ProbeProviderRegistry` 增加可选 `getByModel?(model: string): AIProvider | undefined;`
  - `resolveProbeProvider`：`const provider = (registry.getByModel ? registry.getByModel(modelId) : undefined) ?? (providerType ? registry.getByType(providerType) : undefined);`

### Task 3：验证与交付

- 运行新测试 + `modelCapabilityProbeProviderLookup.test.ts` + `providerSyncIdempotent.test.ts` + 模型管理相关回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #387`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 行为测试锁定精确映射优先级/未注册不回退/松绑定兼容；probe 测试锁定优先精确；源码接线防止 Sync 未写入。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `resolveModelToProviderId` 调用方期望 providerType | 保持原语义不变；精确映射独立存储 |
| 旧模型无精确映射（松绑定） | 走原 providerType 别名回退，兼容旧数据 |
| 精确映射 Provider 被停用/删除 | `providers.get` 为 undefined ⇒ `getByModel` undefined，由 modelRoutingGuard/verify 报可读错误，不误发其他 Provider |
| 内存映射陈旧 | `syncModelToProviderMappings` 每次全量 `set` 替换；`clear()` 清空 |

## 6. 明确不做

- 不改 `resolveModelToProviderId` 返回值；
- 不改 `ProviderRegistry.setProviderTypeAlias` 的既有“最后一个同类型”语义（兼容兼容硬编码 Provider 回退）；
- 不改 `aiService` / `modelClient` 调用链（优先 `getByModel` 已可受益）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #387）
- `ProviderRegistry.ts`：新增 `modelToRegistryId` + `setModelRegistryMappings`；`getByModel` 精确映射优先（命中但未注册返回 undefined，不回退同类型其他实例）；`clear()` 清空精确映射；`resolveModelToProviderId` 语义不变。
- `ProviderSyncService.ts`：`syncModelToProviderMappings` 按 DB Provider UUID 构建 `registryIdById`，写入 `setModelRegistryMappings`（`db:<uuid>`）。
- `ModelCapabilityProbe.ts`：`ProbeProviderRegistry.getByModel?` 可选，`resolveProbeProvider` 优先精确映射再回退 `getByType`。
- 新增 `providerExactModelMapping.test.ts`：精确映射优先/未注册不回退、probe 优先/回退、Sync/Registry 接线断言。
- 验证：定向回归 **24 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`src/entrypoints/mcp-memory.ts:470` 既有类型错误）阻断，本次改动文件无类型报错。
