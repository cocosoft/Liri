# 模型管理运行期生效与列表联动修复方案

- Issue: [#120](https://github.com/cocosoft/Liri/issues/120) `[bug] 模型管理运行期生效与列表联动缺口：图片预算覆盖不生效、context_length 读缓存、探测/删供应商后视图不刷新`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/models/modelImageLimits.ts`
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `client/src/services/modelAdminService.ts`
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/stores/modelAdminStore.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 模型级视觉图片预算保存后不生效 | `PUT /v1/config/...` 经 `ConfigManager.setConfigValue()` 写扁平键 `models.overrides.<modelId>.imagePixelBudget`；运行时 `modelImageLimits.readOverrideRecord()` 只读嵌套对象 `models.overrides[modelId]` |
| 恢复默认/清空图片预算后旧值残留 | `modelAdminService.deleteModelOverride()` 只 DELETE `models.overrides.<modelId>`，删不到扁平叶子键 |
| 编辑上下文窗口后列表 `context_length` 可能回显旧值 | `handleListModels` 用 `getModelContextWindow(pr.modelId)` 读运行时缓存，而非本次 DB 记录的 `pr.contextWindow` |
| 能力探测/供应商变更后模型页视图过期 | `ModelPage` 探测写回后未 `loadModels()`；删/改/启停供应商后未刷新模型与孤儿列表；SSE `providers:changed` 只刷新 provider |

**成功标准**：图片预算扁平键可被运行时解析且重置可清除；`GET /v1/models` 的 `context_length` 与 DB 一致；探测/供应商变更后无需刷新页面即可看到最新模型列表、能力与孤儿区块。

## 2. 实施原则

- 最小外科修改，复用既有 config/模型服务与 SSE 事件，不新增端点与表结构。
- TDD：每项行为先写失败测试，再实现最小修复。
- 不触碰工作区其他并行任务的改动。

## 3. 任务分解

### Task 1：图片预算覆盖读取（后端）

- 测试：扩展 `app/tests/tools/visionModelImageLimits.test.ts`
  - 扁平键 `models.overrides.<modelId>.imagePixelBudget/imageMaxBytes`（含点模型名）可解析；
  - 嵌套对象形态兼容；
  - 相近前缀的其它模型不串值。
- 实现 `app/src/ai/models/modelImageLimits.ts`：
  - 导出纯函数 `resolveModelImageOverride(globalConfig, modelId)`：优先收集扁平前缀键为对象，否则回退嵌套 `models.overrides[modelId]`；
  - `getModelImageLimits` 读取 config 后调用该纯函数。

### Task 2：删除模型 override 叶子键（前端 service）

- 测试：新增 `client/src/services/__tests__/modelAdminService.test.ts`
  - `GET /v1/config` 返回含扁平键的配置；删除 `gemini-2.5-flash` 时删除其两个叶子键，不删除 `gemini-2.5-flash-legacy` / 其它模型。
- 实现 `client/src/services/modelAdminService.ts`：
  - `deleteModelOverride(modelId)` 先 `GET /v1/config`，筛选 `models.overrides.<modelId>` 与其 `.*` 叶子键，再逐键 `DELETE /v1/config/<key>`。

### Task 3：`context_length` 取 DB 记录（后端）

- 测试：扩展 `app/tests/contracts/modelManagementEditContract.test.ts`
  - 断言 `handleListModels` 条目 `context_length: pr.contextWindow`，且不再调用 `getModelContextWindow(pr.modelId)`。
- 实现 `app/src/ai/api/ModelRuntimeAPI.ts`：改为 `context_length: pr.contextWindow`，清理未使用 import。

### Task 4：模型页/SSE 刷新联动（前端）

- 测试：新增 `client/src/tests/modelPageRefreshWiring.test.ts`（宿主接线源码扫描，沿用仓内 `dailyLimitNoticeWiring` 先例）
  - `handleProbeModel` 写回后调用 `loadModels()`；
  - `handleAddModel` 自动探测静态成功后调用 `loadModels()`；
  - `handleDelete` 删除供应商后刷新 `loadModels()` 与 `loadOrphans()`；
  - `handleSave` / 供应商启停后刷新模型与孤儿；
  - `modelAdminStore` 的 `providers:changed` 监听同时刷新孤儿与模型列表。
- 实现：
  - `ModelPage.tsx`：上述 handler 增加 `await loadModels()` / `Promise.all([loadModels(), store.loadOrphans()])`；新增 `handleToggleProvider`；
  - `modelAdminStore.ts`：`providers:changed` 监听调用 `loadProviders()`、`loadOrphans()`、`useModelStore.getState().loadModels()`。

### Task 5：验证与交付

- 运行后端定向测试、前端定向测试、`app`/`client` typecheck、改动文件 ESLint、`lint:models`。
- 提交修复（`Fixes #120`），关闭 Issue，回填本方案实施结果。

## 4. 质量保证

- 纯函数单测锁定扁平/嵌套两种配置形态与含点 modelId。
- service 单测锁定前缀精确匹配，防止误删相近模型配置。
- 契约/接线测试锁定 DB 口径与刷新联动，防止回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 历史嵌套配置仍存在 | 读取优先扁平、回退嵌套，两者兼容 |
| 删除时误删前缀相近模型 | 匹配 `models.overrides.<modelId>` 后必须是结束或 `.`；测试覆盖 |
| 刷新引发额外请求 | 仅在相关写操作成功后刷新；SSE 沿用既有节流入口 |
| 并发任务改动同一文件 | 仅提交本任务相关文件路径；提交前复核 diff |

## 6. 明确不做

- 不迁移/清理历史 config 中的死键（UUID key 等）。
- 不改供应商删除级联停用逻辑、能力探测策略、模型路由。
- 不改 `/v1/config` 通用读写语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #120）
- `modelImageLimits.ts`：新增 `resolveModelImageOverride(globalConfig, modelId)`，优先解析扁平键 `models.overrides.<modelId>.*`，兼容嵌套对象回退；`getModelImageLimits()` 使用该解析。
- `modelAdminService.deleteModelOverride()`：先 `GET /v1/config` 精确匹配 `models.overrides.<modelId>` 与 `.*` 叶子键并逐键 DELETE，避免残留与误删相近前缀模型。
- `ModelRuntimeAPI.ts`：`GET /v1/models` 的 `context_length` 改为直接使用 DB 记录 `pr.contextWindow`（移除 `getModelContextWindow(pr.modelId)` 缓存读取）。
- `ModelPage.tsx`：能力探测写回后刷新列表；添加模型自动探测静态成功后刷新；删除/保存/启停供应商后并行刷新 `loadModels()` 与 `loadOrphans()`。
- `modelAdminStore.ts`：`providers:changed` SSE 监听同步刷新 provider、orphan 与模型列表。
- 验证：
  - 后端定向测试（`visionModelImageLimits` / `modelManagementEditContract` / `modelPricingUpsert` / `visionBoundary` / `modelPricingOwnerScope`）→ **58 pass / 0 fail**；
  - 前端定向测试（`modelAdminService.test.ts` / `modelPageRefreshWiring.test.ts` / `ModelMetaEditor.test.tsx` / `modelEditForm.test.ts` / `modelStore.test.ts`）→ **17 pass / 0 fail**；
  - `client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅存 1 条既有 hook warning）；`lint:models` PASS；
  - `app` typecheck 当前仅剩并行改动中的 `tests/knowledge/sourceBucketScope.test.ts` 2 处无关类型错误（未由本次改动引入）。
