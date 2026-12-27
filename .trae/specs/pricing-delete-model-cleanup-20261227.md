# 定价删除模型级联清理修复方案

- Issue: [#444](https://github.com/cocosoft/Liri/issues/444) `[bug] 定价面板删除模型未清理任务/当前/阶段引用与图片预算 override`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelAPI.ts`
  - `app/src/ai/api/PricingAPI.ts`
  - `app/tests/ai/modelDeleteCleanup.test.ts`（新增）

## 1. 目标与根因

`DELETE /v1/pricing/:modelId` 只删 model_registry 行并异步刷新 ModelRegistry；未清理 `ai_app_model_configs`（任务/current/phase，按 UUID 匹配）、ModelRouter UUID 缓存、图片预算 override，导致删除后引用悬空与配置残留。

**成功标准**：
- 抽出共享 `cleanupDeletedModelArtifacts({id, modelId})`：清图片预算 override、await 刷新 ModelRegistry、invalidateUuidCache、cleanupTaskRef(id)；
- `handleDeleteModel` 与 `handleDeletePricing` 共用；定价删除先取 existing 得到 UUID/modelId，删除成功后执行清理；
- 失败仅 warning 不影响删除结果响应。

## 2. 实施原则

- 单一实现：helper 放 `ModelAPI.ts` 导出；`PricingAPI` 动态 import 避免静态耦合。
- 清理采用 await + 各自 catch warning，确保响应前引用清理已完成；不改变删除失败/成功语义。
- TDD：spy 真实单例方法验证 helper 行为 + handler 接线断言。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelDeleteCleanup.test.ts`：
  - spy `getConfigManager().mutateConfigFile` 执行假 draft（保留 override 键用于断言被删除）；
  - spy `ModelRegistry.getInstance().refreshDbPricing`（resolve 0/undefined，按签名）、`modelRouter.invalidateUuidCache`、`modelRouter.cleanupTaskRef`（resolve []）；
  - 调用 `cleanupDeletedModelArtifacts({ id:'uuid-1', modelId:'m-1' })`；
  - 断言 `cleanupTaskRef` 收到 `'uuid-1'`、`invalidateUuidCache`/`refreshDbPricing` 调用、mutateConfigFile 中 override 键被删除；
  - finally 恢复所有 spy；
  - 源码接线断言：
    - `ModelAPI.handleDeleteModel` 调用 `cleanupDeletedModelArtifacts(existing)`；
    - `PricingAPI.handleDeletePricing` 中 `getPricing(modelId)` 在 `deletePricing(modelId)` 前，`cleanupDeletedModelArtifacts(existing)` 在删除后且有条件/容错。
- 先运行确认失败（导出缺失/接线缺失，RED）。

### Task 2：实现

- `ModelAPI.ts`：
  ```ts
  export async function cleanupDeletedModelArtifacts(model: {
    id: string;
    modelId: string;
  }): Promise<void> {
    try {
      clearModelImageOverride(model.modelId);
    } catch (err) {
      logger.warning('清理模型图片预算 override 失败', {
        modelId: model.modelId,
        error: (err as Error).message,
      });
    }
    const { ModelRegistry } = await import('../models/ModelRegistry.js');
    await ModelRegistry.getInstance()
      .refreshDbPricing()
      .catch((er: unknown) => {
        logger.warning('refreshDbPricing 失败', { error: (er as Error).message });
      });
    const { modelRouter } = await import('../modelRouter.js');
    await modelRouter.invalidateUuidCache().catch((er: unknown) => {
      logger.warning('invalidateUuidCache 失败', { error: (er as Error).message });
    });
    await modelRouter.cleanupTaskRef(model.id).catch((er: unknown) => {
      logger.warning('cleanupTaskRef 失败', { error: (er as Error).message });
    });
  }
  ```
  - `handleDeleteModel` 删除成功后替换原重复清理块为 `await cleanupDeletedModelArtifacts(existing);`（保留 DB/404/catch 逻辑）。
- `PricingAPI.ts` `handleDeletePricing`：
  - `const existing = await modelPricingService.getPricing(modelId);`
  - `const ok = await modelPricingService.deletePricing(modelId);`
  - `if (ok && existing) { const { cleanupDeletedModelArtifacts } = await import('./ModelAPI.js'); await cleanupDeletedModelArtifacts(existing); }`
  - 保留 `sendJson(res, { success: ok })`。

### Task 3：验证与交付

- 运行新测试 + `modelOverrideCleanup.test.ts` + `modelBulkImportPricing.test.ts` + 相关回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #444`），关闭 Issue，回填实施结果。

## 4. 质量保证

- helper 行为测试锁定四项清理动作与 UUID 参数；接线测试锁定定价删除顺序与 `handleDeleteModel` 复用。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 清理步骤失败阻断删除响应 | 每项独立 catch + warning，不抛出 |
| 删除失败（ok=false）误清理 | 仅 `ok && existing` 才清理；现有 record 只读 |
| 循环依赖 ModelAPI ↔ PricingAPI | PricingAPI 动态 import ModelAPI；ModelAPI 不 import PricingAPI |
| `refreshDbPricing` 返回类型 | 测试 mock 按其签名返回；实现只 await/catch |

## 6. 明确不做

- 不改 `deletePricing` 的 `is_custom=1` SQL 语义。
- 不改 PricingPanel UI 文案/删除确认。
- 不改 `handleDeleteModel` 的 DB 删除/404 语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #444）
- `ModelAPI.ts`：导出 `cleanupDeletedModelArtifacts({id, modelId})`（清图片预算 override、await 刷新 ModelRegistry、invalidateUuidCache、cleanupTaskRef(id)，各自容错 warning）；`handleDeleteModel` 复用该 helper。
- `PricingAPI.ts`：`handleDeletePricing` 删除前 `getPricing(modelId)` 取 existing，删除成功后 `cleanupDeletedModelArtifacts(existing)`（动态 import 避免耦合）。
- 新增 `modelDeleteCleanup.test.ts`（helper 四项清理 spy 行为 + Pricing/Model 删除接线）；同步更新 #361 接线断言。
- 验证：定向回归 **16 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`src/entrypoints/mcp-memory.ts` 既有类型错误）阻断，本次改动文件无类型报错。
