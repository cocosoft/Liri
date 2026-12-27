# 模型管理编辑链路与 DB 事实源一致性修复方案

- Issue: [#83](https://github.com/cocosoft/Liri/issues/83) `[bug] 模型管理编辑链路与 DB 事实源不一致：列表卡片损坏、能力丢失、元数据假保存`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = `.trae/architecture/fix-evidence-registry.json` 与本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/src/ai/api/ModelAPI.ts`
  - `app/src/ai/models/ModelPricingService.ts`
  - `client/src/types/model.ts`
  - `client/src/stores/modelStore.ts`
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/components/modelAdmin/ModelMetaEditor.tsx`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 内联「编辑」保存后列表卡片字段丢失 | `modelStore.updateModel()` 用 `PUT /v1/models/:id` 返回的 `ModelPricingRecord` 替换了 `ModelInfo`（字段契约不同） |
| 能力展示/保存失真、无法清空 | `GET /v1/models` 未返回 DB `capabilities`；前端按 `type` 反推；空输入传 `undefined` 被后端视为「保留旧值」 |
| 「元数据」保存后列表不变 | `ModelMetaEditor` 把 DB 字段写入 `config.models.overrides.<UUID>.*` 死配置，运行期只有 `modelImageLimits` 读取 image 字段且按模型名匹配；标题/显示名显示 UUID |
| `POST /v1/models` 更新已存在模型时 `is_custom` 不变 | `ModelPricingService.upsertPricing()` UPDATE 分支未写 `is_custom/enabled`；INSERT 忽略 `params.enabled` |

**成功标准**：模型管理页的所有编辑入口均以 `model_registry`（DB）为唯一事实源；保存后无需刷新即可看到正确字段；能力可展示、保存、清空；元数据编辑器读写 DB 字段，图片预算仍写 config override 但以规范 `modelId` 为 key。

## 2. 实施原则

- 外科手术式修改，不重构无关模块；复用既有 `PUT /v1/models/:id` 与 `modelService`/`modelAdminService`。
- DB 唯一事实源（`model-usage.md` D1）；不新增按模型名硬编码属性表。
- TDD：每个行为先写失败测试，再写最小实现。
- 保持 `GET /v1/models` 既有字段与语义，只新增 `capabilities`、`maxOutputTokens` 字段。

## 3. 任务分解

### Task 1（后端）：`upsertPricing` 写回 `isCustom/enabled`

- 测试：新增 `app/tests/ai/modelPricingUpsert.test.ts`
  - INSERT 传 `enabled:false` ⇒ 落库 `enabled=false`；
  - UPDATE 传 `isCustom:true, enabled:false` ⇒ 落库两字段更新；
  - UPDATE 未传 `isCustom/enabled` ⇒ 保留旧值。
- 实现 `ModelPricingService.ts`：
  - UPDATE SQL 增加 `enabled = ?`, `is_custom = ?`，参数取 `params.enabled ?? existing.enabled`、`params.isCustom ?? existing.isCustom`；
  - INSERT 的 `enabled` 参数取 `params.enabled ?? true`（`is_custom` 保持 `params.isCustom ? 1 : 0`）。

### Task 2（后端）：模型列表返回真实 `capabilities` / `maxOutputTokens`

- 测试：契约测试断言 `GET /v1/models` 映射返回 `capabilities`（DB 原始数组）与 `maxOutputTokens`，并同步前端 `ModelInfo` 类型声明。
- 实现 `ModelRuntimeAPI.handleListModels` 条目增加：
  - `capabilities: pr.capabilities ?? []`
  - `maxOutputTokens: pr.maxOutputTokens`
- 同步 `.trae/docs/api-spec.md` 中 `GET /v1/models` 字段说明（如已有相应条目）。

### Task 3（前端）：内联编辑与 store 契约

- 测试：
  - `client/src/components/modelAdmin/__tests__/modelEditForm.test.ts`：能力解析/拼接；空输入序列化为 `[]` 而非 `undefined`；`maxPixels` 解析。
  - `client/src/stores/__tests__/modelStore.test.ts`：`updateModel` 在 PUT 后重新加载 canonical 列表并保留 `ModelInfo` 字段。
- 实现：
  - 新增 `client/src/components/modelAdmin/modelEditForm.ts`（`formatCapabilities`、`parseCapabilities`、`buildInlineModelUpdate`）。
  - `ModelInfo` 增加 `capabilities?: string[]`、`maxOutputTokens?: number`。
  - `ModelPage.handleStartEditModel` 用 `model.capabilities` 初始化；`handleSaveEditModel` 用 helper 始终传 `capabilities` 数组。
  - `modelStore.updateModel` 在 PUT 后 `modelService.list()`，用 canonical 列表替换 `models` 并返回匹配项；失败走既有错误处理。

### Task 4（前端）：`ModelMetaEditor` 改为 DB 真源

- 测试：`client/src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`
  - 以 `ModelInfo` 初始化：标题/显示名用模型名（非 UUID），能力勾选使用真实 `capabilities`；
  - 保存：`modelService.update(model.id, ...)` 写入 DB 字段；未改价格时不提交价格字段（避免 `pricingSource` 误变 manual）；
  - 图片预算 config override 使用规范 `model.modelId`（非 UUID）作为 key。
- 实现：
  - Props 改为 `model: ModelInfo`；`ModelPage` 传入当前模型。
  - 移除从 config 读取/写入 displayName/contextWindow/maxOutputTokens/pricing/capabilities 的死路径；这些字段读模型列表并由 `PUT /v1/models/:id` 保存。
  - `imagePixelBudget/imageMaxBytes` 继续走 config override，但 key 用 `model.modelId`；清空时先删除旧 override 再写入非空项。
  - 能力定义加载不再注入默认能力（避免未改动也把默认能力写入 DB）。

### Task 5：验证与交付

- 运行：
  - `cd app && bun test tests/ai/modelPricingUpsert.test.ts`
  - `cd client && bun run test -- src/components/modelAdmin/__tests__/modelEditForm.test.ts src/stores/__tests__/modelStore.test.ts src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`
  - `cd app && bun run typecheck`
  - `cd client && bun run typecheck`
  - 相关 ESLint（改动文件）与 `bun run lint:doc-drift` / 相关门禁按需。
- 提交修复（含 `Fixes #83`），关闭 Issue，回填本方案「实施结果」。

## 4. 质量保证

- 单测覆盖上述失败模式（清空能力、价格未改不误标 manual、UUID 与 modelId 区分、is_custom/enabled 更新）。
- 静态契约测试锁定列表字段与前端类型。
- 不保留临时脚本/测试数据；不触碰工作区中无关的未提交改动。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 既有调用方依赖 `PUT /v1/models/:id` 返回 DB record | 不改后端响应；改为前端 store 重新拉取 canonical 列表 |
| `ModelMetaEditor` 改 DB 后价格字段误标 manual | 仅当价格值变化时才提交价格字段 |
| 清空能力误清其它字段 | 后端 `upsertPricing` UPDATE 仅在传入 capabilities 时覆盖；前端始终传完整当前能力数组 |
| 图片预算 override 旧 key（UUID）残留 | 新保存使用规范 `modelId`；重置/清理按规范 key 操作，历史 UUID key 不影响运行期读取 |
| 配置 override 删除接口语义 | 复用既有 `deleteModelOverride`，只针对规范 `modelId` |

## 6. 明确不做

- 不迁移历史 `models.overrides.<UUID>` 旧配置（当前无运行期消费者，避免猜测式数据迁移）。
- 不改模型路由、定价计费、Provider 管理逻辑。
- 不新增数据库列或表结构。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #83）
- 后端 `ModelPricingService.upsertPricing`：UPDATE 写回 `is_custom/enabled`（未传保留旧值），INSERT 尊重 `params.enabled`。
- 后端 `GET /v1/models`：新增 `capabilities`（DB 原样数组）与 `maxOutputTokens`；前端 `ModelInfo` 补齐字段。
- 前端 `modelStore.updateModel`：保存后重新拉取 canonical 模型列表（修复卡片字段丢失）。
- 前端内联编辑：能力从 DB `capabilities` 初始化，空输入显式传 `[]` 可清空（新增 `modelEditForm.ts`）。
- 前端 `ModelMetaEditor`：改为读写 DB 字段（`PUT /v1/models/:id`），仅价格变化才提交价格字段；图片预算 override key 改为规范 `modelId`，标题/显示名改用模型名。
- `.trae/docs/api-spec.md`：同步 `GET /v1/models` 新字段。
- 验证：
  - 后端定向测试（`modelPricingUpsert` / `modelManagementEditContract` / `modelPricingOwnerScope` / `modelRegistryOwnerScope` / `visionBoundary` / `crossDeploymentContract`）→ **73 pass / 0 fail**；
  - 前端定向测试（`modelEditForm.test.ts` / `modelStore.test.ts` / `ModelMetaEditor.test.tsx`）→ **9 pass / 0 fail**；
  - `app` typecheck 通过、`client` typecheck 通过、改动文件 ESLint 0 error（`ModelPage` 仅存 1 条既有 hook warning）、`lint:models` PASS；
  - 全量套件说明：client 全量仅 `pencil.test.ts` 并发负载下超时，单独复跑 **3/3 pass**；app 全量存在既有无关 memory 测试失败，未由本改动引入。
