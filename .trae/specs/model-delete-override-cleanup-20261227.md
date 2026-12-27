# 删除模型清理图片预算 override 方案

- Issue: [#361](https://github.com/cocosoft/Liri/issues/361) `[bug] 删除模型未清理图片预算 override：重新添加同名模型继承旧限制、配置残留`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/models/modelImageLimits.ts`
  - `app/src/ai/api/ModelAPI.ts`
  - `app/tests/ai/modelOverrideCleanup.test.ts`（新增）

## 1. 目标与根因

`handleDeleteModel` 删除 model_registry 行后未清理 `models.overrides.<raw/encoded modelId>.*`（及历史嵌套）配置；重新添加同名模型继承旧图片预算且配置永久残留。

**成功标准**：删除模型成功后按 `existing.modelId` 清理该模型全部形态 override（扁平 raw/encoded 精确键+前缀键、嵌套对象键），相似前缀模型不受影响；清理失败仅 warning 不阻断删除；模型不存在仍 404。

## 2. 实施原则

- 在 `modelImageLimits.ts` 增加纯函数 `collectModelOverrideKeys` 与 `clearModelImageOverride`（`configManager.mutateConfigFile`），复用已有 raw/encodeURIComponent 双形态口径。
- `handleDeleteModel` 删除前取 existing（不存在 404），删除成功后 best-effort 清理并 warning 日志。
- TDD：spy `configManager.mutateConfigFile` 测试清理函数（假 draft，不写盘）+ handler 源码接线断言。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelOverrideCleanup.test.ts`：
  - `collectModelOverrideKeys(fakeConfig, 'gemini-2.5-flash')` 返回：
    - raw 精确键/点前缀键；
    - encoded 形态键（`qwen3-vl:latest` ⇒ `qwen3-vl%3Alatest`）；
    - 不包含 `gemini-2.5-flash-legacy` / `gemini-2.5-flashy` / 无关键；
  - `clearModelImageOverride('gemini-2.5-flash')`：spy `configManager.mutateConfigFile` 执行假 draft mutator，断言扁平前缀键与 `models.overrides['gemini-2.5-flash']` 嵌套键被删除、相似前缀保留、返回清理数量；
  - 源码接线断言 `handleDeleteModel`：`getPricingById(id)` 在 `deleteModelById(id)` 之前，`clearModelImageOverride(existing.modelId)` 在 `deleteModelById` 之后且包在 try/catch 中。
- 先运行确认失败（导出缺失/接线缺失，RED）。

### Task 2：实现

- `modelImageLimits.ts`：
  ```ts
  export function collectModelOverrideKeys(
    globalConfig: Record<string, unknown> | null | undefined,
    modelId: string | undefined
  ): string[] {
    if (!globalConfig || !modelId) return [];
    const ids = Array.from(new Set([modelId, encodeURIComponent(modelId)]));
    return Object.keys(globalConfig).filter((key) =>
      ids.some((id) => {
        const exact = `models.overrides.${id}`;
        return key === exact || key.startsWith(`${exact}.`);
      })
    );
  }

  export function clearModelImageOverride(modelId: string | undefined): number {
    if (!modelId) return 0;
    let removed = 0;
    configManager.mutateConfigFile((draft) => {
      const record = draft as unknown as Record<string, unknown>;
      for (const key of collectModelOverrideKeys(record, modelId)) {
        delete record[key];
        removed++;
      }
      const ids = Array.from(new Set([modelId, encodeURIComponent(modelId)]));
      const overrides = (record.models as { overrides?: Record<string, unknown> } | undefined)
        ?.overrides;
      if (overrides) {
        for (const id of ids) {
          if (Object.prototype.hasOwnProperty.call(overrides, id)) {
            delete overrides[id];
            removed++;
          }
        }
      }
    });
    return removed;
  }
  ```
- `ModelAPI.ts`：
  - 静态导入 `clearModelImageOverride`（或动态 import，按文件现有风格；ModelAPI 建议静态导入 modelImageLimits）；
  - `handleDeleteModel`：
    ```ts
    const existing = await modelPricingService.getPricingById(id);
    if (!existing) { sendError(res, '模型不存在', 404); return; }
    const ok = await modelPricingService.deleteModelById(id);
    if (!ok) { sendError(res, '模型不存在', 404); return; }
    try { clearModelImageOverride(existing.modelId); } catch (err) { logger.warning('清理模型图片预算 override 失败', { modelId: existing.modelId, error: (err as Error).message }); }
    ```

### Task 3：验证与交付

- 运行新测试 + `visionModelImageLimits.test.ts` + 模型管理相关回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #361`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯函数/清理函数测试覆盖 raw/encoded/嵌套/相似前缀；接线测试锁定顺序；清理失败不阻断删除。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| ConfigManager 未 enableConfigs 导致写拒绝 | 删除主流程已成功；catch 仅 warning，不返回 500 |
| 误删相似模型 override | 精确键 + `.` 前缀匹配；测试覆盖 `-legacy`/`-flashy` |
| 编码键与原始键并存 | 两种 id 均收集 |
| 嵌套对象删除同 key 重复计数 | 精确计数不要求；测试断言 removed>0 与内容 |

## 6. 明确不做

- 不清理全局 `models.overrides` 其它模型键。
- 不改前端 `deleteModelOverride`。
- 不改 `ModelMetaEditor` 文案/按钮（另有优化建议）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #361）
- `modelImageLimits.ts`：新增 `collectModelOverrideKeys(globalConfig, modelId)`（raw/encoded 精确键+点前缀，不误伤相似前缀）与 `clearModelImageOverride(modelId)`（`configManager.mutateConfigFile` 删除扁平键与历史嵌套 `models.overrides[id]`）。
- `ModelAPI.ts`：`handleDeleteModel` 删除前 `getPricingById(id)` 取 existing（404 语义不变），DB 删除成功后 best-effort `clearModelImageOverride(existing.modelId)`，失败仅 warning 不阻断删除。
- 新增 `modelOverrideCleanup.test.ts`：原始/编码键收集、相似前缀不误删、扁平+嵌套清理（spy 假 draft）、handler 顺序接线。
- 验证：定向回归 **14 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
