# 模型能力探测 Provider 定位修复方案

- Issue: [#162](https://github.com/cocosoft/Liri/issues/162) `[bug] 模型能力探测 Provider 定位 id 类型错配：用 providerType 调 get() 找不到 db:uuid 并抛异常`
- 日期：2026-12-27
- 状态：**实施中**（事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/services/ModelCapabilityProbe.ts`
  - `app/tests/ai/modelCapabilityProbeProviderLookup.test.ts`（新增）

## 1. 目标与根因

`resolveModelToProviderId()` 返回 providerType（`ollama` 等），而 DB 同步 Provider 在注册表 key 为 `db:<uuid>`，`ProviderRegistry.get(providerType)` 会抛 `Provider not found`；`probe()` 未捕获，导致能力探测对 DB 驱动 Provider 直接失败/500，且 provider 未找到时丢失 providerType。

**成功标准**：`probe()` 使用 `getByType(providerType)` 解析（支持 `db:<uuid>` 别名与 legacy 直接 id）；Provider 未找到时按契约返回 `method:'failed'` 并保留 `providerType`，不抛异常。

## 2. 实施原则

- 最小改动：只改 `ModelCapabilityProbe.ts` 的 Provider 定位与测试依赖注入；不改 `ProviderRegistry` / 同步逻辑 / API。
- 默认生产路径行为不变（真实同步 + 单例注册表）。

## 3. 任务分解

### Task 1（TDD）：写失败测试

- 新增 `app/tests/ai/modelCapabilityProbeProviderLookup.test.ts`：
  - 使用真实 `ProviderRegistry`：注册 id `db:uuid` 的 probeable Provider、`setProviderTypeAlias('ollama','db:uuid')`、`setModelMappings({ 'qwen3-vl:latest' → 'ollama' })`；
  - `resolveProbeProvider('qwen3-vl:latest', registry)` 应返回 `{ providerType:'ollama', provider: 该Provider }`；
  - `new ModelCapabilityProbe({ syncProviders: async()=>{}, registry }).probe('qwen3-vl:latest')` 应返回 `method:'static'` 与探测结果（不抛异常）；
  - 仅映射 providerType 但无注册 Provider 时，`probe` 返回 `method:'failed'`、`providerType:'openai'`，不抛错。
- 先运行确认失败（RED，导出缺失/构造参数未支持）。

### Task 2：实现

- 导出接口 `ProbeProviderRegistry`（`resolveModelToProviderId` / `getByType`）与纯函数 `resolveProbeProvider(modelId, registry)`。
- `ModelCapabilityProbe` 增加可选构造参数 `{ syncProviders?: () => Promise<unknown>; registry?: ProbeProviderRegistry }`，默认使用真实 `syncDBProvidersToRegistry` 与单例 `providerRegistry`。
- `probe()` 用 `resolveProbeProvider` 替换 `get(providerId)`，保留 `providerType`；未找到返回 failed。

### Task 3：验证与交付

- 运行新测试、`OllamaCapabilityProbe`、`ModelCapabilityProbe` 相关回归；`app` typecheck（若被并行改动阻断则记录）、改动文件 ESLint；提交修复（`Fixes #162`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试使用真实 `ProviderRegistry` 验证 `db:<uuid>` 别名解析路径，同时覆盖未注册 Provider 不抛错契约。
- 既有多租户/同步逻辑不改，回归风险低。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 多 Provider 同类型时选哪一个 | 与 `ProviderRegistry.getByType` 现有全局口径一致（类型别名最后一个同步者），不新增分支 |
| 新增构造参数影响单例导出 | 默认空参数走原真实依赖；导出单例不变 |
| 探测路径误吞错误 | `probeCapabilities()` 内部异常仍走既有 handleError + failed 分支 |

## 6. 明确不做

- 不改 `ProviderRegistry` / `ProviderSyncService` 的注册语义。
- 不改 `aiService` 的 `getOrCreate(providerType)` 路径。
- 不改探测结果持久化（`persist`）。

## 7. 实施结果（待回填）

- 待实施完成后回填测试输出与提交号。
