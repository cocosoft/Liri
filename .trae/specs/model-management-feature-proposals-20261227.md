# 模型管理模块新功能建议方案

- 日期：2026-12-27
- 状态：**建议已登记 Issue，待排期**（未实施；本文档仅作为需求方案与验收口径，不包含代码变更）
- 范围：模型管理模块（供应商 / 模型注册表 / 定价 / 任务分工 / 阶段偏好 / 能力探测）

## 0. 现有能力核对（避免重复建设）

| 建议 | 仓库现状核对 | 结论 |
|------|--------------|------|
| 配置导出/导入 | `client/src/i18n/locales/{zh,en}/settings.ts` 仅有未使用的 `exportConfig`/`importConfig` 文案；`modelAdminService`/`ModelPage` 无模型配置导出导入；现有 `/v1/config` 不覆盖 `model_registry`、`ai_providers` 与任务分工 DB 数据 | 有效，需新增模型管理域导出/导入 |
| 批量操作 | 仅存在「批量导入获取到的模型」（`handleBulkImportModels`）与批量余额查询；已存在模型的批量启停/删除/改价/改能力无 API/UI | 有效，可复用现有单条服务语义做批量编排 |
| 健康诊断 | `app/src/ai/health/ModelHealthCheck.ts` 已定义 `ModelHealthChecker`，但全仓仅自身引用、未启动、无 HTTP API、无 UI；另有 `orphanModels`、`validateTaskRoutingTargets`、`needsCredentialRepair`、能力探针等可复用判据 | 有效，需复用既有判据并暴露诊断 API/面板，避免另起一套规则 |

## 1. 新功能建议一：模型管理配置导出/导入（不含凭据）

### 问题 / 场景
供应商、模型元数据/定价、任务分工与阶段偏好分散在 `ai_providers`、`model_registry`、`ai_app_model_configs` 与 `models.overrides.*`；换机、备份、团队共享配置只能手工重录，易漏字段。

### 方案范围（v1）
- 导出 JSON（带 `schemaVersion`）：
  - providers 元数据：`name/providerType/baseUrl/modelsUrl/requiresAuth/category/isActive/sortIndex/notes/icon/iconColor`；**绝不导出 `apiKey`/凭据文件内容/可能含密钥的自定义 `headers` 值**（headers 可导出字段名清单或提示需手工重填，明确处理策略）；
  - models：`modelId/displayName/contextWindow/maxOutputTokens/maxPixels/capabilities/定价字段（input/output/cache/计费模式/分时价/价格来源）/enabled/isCustom` + 供应商引用（按 `name+providerType` 或 `providerType` 稳定键，不依赖本地 UUID）；
  - 任务分工（task→modelId）、阶段偏好（phase→modelId）、图片预算 override（`models.overrides` 中受管字段）。
- 导入：
  - 支持 dry-run/预览 diff（新增/更新/跳过/冲突）；
  - 凭据一律不导入/不覆盖（导入后缺失凭据由现有 `findMissingCredentialProvider`/`AI_CRED_1001` 引导修复）；
  - 冲突策略明确（按稳定键 merge，默认不删除本地独有项；replace 需显式确认并仅限模型管理域）；
  - 复用现有 service 校验（模型/供应商字段校验、任务可用性校验），逐项返回失败原因；
  - 导入成功刷新 ModelRegistry / ModelRouter UUID / ProviderRegistry 映射（复用 `refreshProviderModelMappings` 与 `cleanupDeletedModelArtifacts` 理念）。

### 非目标
- 不迁移 API Key/CredentialStore/聊天历史/用量日志/全局 config 其它域。
- 不做云同步/多端冲突合并。

### 验收标准
- 导出文件重新导入空环境后，供应商（无凭据）、模型元数据/定价、任务分工、阶段偏好与图片预算 override 与导出前一致；
- 导入不修改 CredentialStore/不泄漏密钥；dry-run 无 DB 副作用；部分失败有逐项明细；未知/旧 schemaVersion 明确拒绝或兼容策略。

## 2. 新功能建议二：模型列表批量操作与逐项失败明细

### 问题 / 场景
模型列表大量模型时逐条启停/删除/改价效率低；批量删除或改价若中途失败缺少精确反馈与部分成功语义。

### 方案范围
- 前端模型列表增加勾选（全选当前可见/按过滤结果选择），工具栏批量操作：启用/停用、删除（二次确认显示数量）、批量改价（输入/输出单价，或按字段选择）、批量能力标签（可选 v1.1）。
- 后端批量端点（或复用现有单条 handler 服务的批处理函数）：
  - 输入 `{ ids?: string[], modelIds?: string[] }` + action payload；
  - 逐项执行并返回 `{ results: [{ id, modelId, ok, error? }], succeeded, failed }`；
  - 校验规则复用现有（启用/删除/update 语义，删除走共享 `cleanupDeletedModelArtifacts`，改价走 `upsertPricing` 手工价格逻辑避免误改 pricingSource 规则由统一映射决定）；
  - 部分失败不整体回滚（每项独立），汇总失败原因给 UI；写操作后刷新运行期缓存/映射（复用 #487 机制）。
- UI 显示成功/失败数量与失败列表；失败项保持选中便于重试。

### 验收标准
- 批量启停/删除/改价部分失败时返回逐项结果，UI 准确展示成功数与失败原因；
- 批量删除复用级联清理（任务引用/缓存/override），批量改价正确标记 manual/不误覆盖未改字段；
- 空选择/重复 id/无效 id 有明确 400 或逐项失败，不产生部分脏写；前端有测试与后端回归测试。

## 3. 新功能建议三：模型管理健康诊断面板

### 问题 / 场景
模型不可用原因分散：供应商停用、凭据文件缺失、模型禁用、孤儿模型、任务分工/当前模型/阶段映射指向已删/禁用模型、能力标签与实际探针不一致等；用户需在多个页面/弹窗排查。

### 方案范围
- 后端新增诊断 API（如 `GET /v1/models/diagnostics`），**聚合现有判据**，不重复实现：
  - provider：`isActive=false`、`needsCredentialRepair`（占位符+凭据缺失）、baseUrl/模型拉取失败（可选按需探测）；
  - model：`enabled=0`、绑定供应商不存在/未激活、模型无供应商绑定、`collectOrphanModels`；
  - 路由引用：任务分工/阶段映射/`current`/`default` 指向不存在或禁用模型（复用 `validateTaskRoutingTargets` 口径、只读）；
  - 能力：本地 Provider 可选静态探针差异提示（复用 `ModelCapabilityProbe`，不自动改配置）；
  - 现有 `ModelHealthCheck.ts` 处理：明确将其纳入/改造为 provider 探测结果来源或标注为遗留未接线模块，避免两套健康状态。
- 前端 `ModelPage` 增加「诊断」区块/面板：按严重级别分组、逐项给出原因与修复入口（跳转编辑供应商/填写凭据/启用供应商/重绑/清理引用/重新探测能力）；
- v1 以只读诊断 + 安全的一键操作（启用供应商、清理失效任务引用、删除孤儿等需确认的操作）为主，不自动修改用户定价/模型定义。

### 验收标准
- 对构造的坏配置（停用/缺凭据/孤儿/任务指向禁用模型）诊断 API 能逐项返回类型、target、原因、severity；
- 修复入口操作后重新诊断结果消失；无重复判据（复用现有 helper 并在测试中验证）；
- 诊断只读路径无 DB 写副作用；修复操作有确认与逐项结果。

## 4. 优先级与依赖建议

1. **P1 导出/导入**：数据迁移/备份价值最高；需先明确 headers/凭据不导出策略与稳定键。
2. **P1/P2 批量操作**：依赖既有单条 service 语义与 #487 映射刷新；删除必须复用 `cleanupDeletedModelArtifacts`。
3. **P2 健康诊断**：依赖现有 helper 复用与 `ModelHealthCheck` 取舍；可先做只读 API + 面板，再逐步加一键修复。

## 5. 对应 GitHub Issue（已提交，OPEN 待排期）

- 导出/导入：[#527](https://github.com/cocosoft/Liri/issues/527) `[feature] 模型管理配置导出/导入（不含凭据）：模型/供应商元数据/任务分工/阶段偏好`
- 批量操作：[#528](https://github.com/cocosoft/Liri/issues/528) `[feature] 模型列表批量操作（启停/删除/改价/能力）与逐项失败明细`
- 健康诊断：[#529](https://github.com/cocosoft/Liri/issues/529) `[feature] 模型管理健康诊断面板：聚合凭据/供应商/孤儿/失效引用并支持一键修复`

以上均为需求登记 issue，保持 OPEN 等待排期；本次仅提交方案与 issue，不包含功能实现代码。

## 6. 追加新功能建议（2026-12-27）

### 6.1 新功能建议四：任务分工主备模型（fallback）配置与路由降级

#### 现有能力核对
- `AppModelConfigService` 的 `AppModelConfig` / `ai_app_model_configs` 表已存在 `fallbackModel` / `fallbackProviderId`（`fallback_model` / `fallback_provider_id`）字段，`ConfigAPI.handleSetAppConfig` 已支持写入；但全仓 grep 仅出现在 `AppModelConfigService.ts` 与 `ConfigAPI.ts`，**ModelRouter 不读取、任务分工 API/UI 不暴露、无运行时降级逻辑**，字段处于休眠状态。

#### 问题 / 场景
当前任务分工只配置一个模型；当该模型被禁用/供应商停用/供应商凭据缺失/模型被删除，或运行时请求失败时，任务直接失败或需人工切换全局模型。用户希望为关键任务（chat/coding/agent/knowledge_compile/translation 等）配置备用模型，主模型不可用时自动或可配置地降级。

#### 方案范围（分阶段）
- **v1（配置与静态路由降级）**：
  - 复用现有 `fallback_model` / `fallback_provider_id` 字段，不新建表；
  - `GET /v1/models/tasks` 返回每个任务主模型与 fallback（含来源/可用性）；`PUT /v1/models/tasks` 兼容旧扁平格式，同时支持 fallback 映射（或新增 `GET/PUT /v1/models/fallbacks`，二选一后写方案确认）；
  - `TaskAssignment` 每个任务/角色增加可选「备用模型」下拉；保存时校验主/备目标可用性（复用 `validateTaskRoutingTargets` 与只校验改动键口径），允许主备相同/为空；
  - `ModelRouter.resolve/resolveAsync` 在主目标不存在、模型 `enabled=0`、绑定供应商不存在/未激活/凭据缺失（`needsCredentialRepair`）时回退到 fallback 并记录可观测日志（决策来源 `fallback`）；主备都不可用时保持现有明确报错。
- **v2（可选）：运行期失败自动重试**
  - 仅在明确配置/开关下，对可重试错误（网络/5xx/429 等）尝试 fallback 模型；需避免非幂等请求重复副作用，单独评估后实施。
- 删除/重绑模型时级联更新/清理 fallback 引用（扩展现有 `purgeModelRefs` 检查键集合）；Provider 删除停用时同步考虑 fallback 解析。

#### 验收标准
- 任务分工 UI/API 可读写 fallback；旧客户端扁平 tasks 载荷兼容；
- 主模型不可用（禁用/供应商停用/缺凭据/模型删除）时路由解析命中 fallback 并带来源可观测日志；主备均不可用返回明确错误；
- fallback 引用在模型删除/重绑后正确清理；校验失败 400 且不写入；有前后端回归测试。

#### 对应 Issue
- [#556](https://github.com/cocosoft/Liri/issues/556) `[feature] 任务分工主备模型（fallback）配置与路由降级`（OPEN 待排期）

### 6.2 新功能建议五：Provider 编辑表单补齐高级配置（modelsUrl / headers / category）

#### 现有能力核对
- 后端 `ProviderManager.createProvider/updateProvider` 已支持 `modelsUrl`、`headers`、`category`（`ProviderAPI.toCreateProviderParams` / `updateProvider` 均透传）；但前端 `ProviderFormSchema` 仅渲染 name/providerType/baseUrl/apiKey/notes/requiresAuth，`ProviderEditorModal` 仅继承预设/旧值，用户无法在 UI 新建/修改 `modelsUrl`、自定义 `headers`、`category`（自定义 OpenAI 兼容网关/代理常用）。

#### 问题 / 场景
- 自定义网关模型列表路径不是 `<baseUrl>/models` 时无法配置 `modelsUrl`；
- 代理/企业网关需要附加 `headers`（如自定义鉴权/路由头）时只能手工改 DB；
- 新建自定义 Provider 无法选择/复用 `category` 分类，列表展示与分组信息缺失。

#### 方案范围
- `ProviderFormSchema` 增加高级字段（可折叠"高级选项"区避免表单臃肿）：
  - `modelsUrl`（可选文本，留空使用默认）；
  - `category`（可选下拉，枚举复用后端 `ProviderCategory`，与 `providerPresets` 分类一致）；
  - `headers`（可选；建议 UI 以 `Key: Value` 多行或 JSON 编辑；因 headers 可能含密钥，回显需脱敏/仅显示 key 或 `hasHeaders` 标记，保存时支持保留未改值与清空，参照现有 API Key write-only 交互）；
- 前后端字段校验与长度限制；`ProviderEditorModal` 回填/保存；`ProviderAPI` 已有透传，补齐校验与测试；
- 不改 ProviderRegistry/DB schema。

#### 验收标准
- 新建/编辑 Provider 可配置并持久化 modelsUrl/category/headers；留空/清空语义明确；密钥类 header 不在 GET 响应/日志/前端回显泄漏；
- 既有 Provider 表单字段与测试不回归；新增组件/契约测试覆盖。

#### 对应 Issue
- [#557](https://github.com/cocosoft/Liri/issues/557) `[feature] Provider 编辑表单补齐高级配置（modelsUrl / headers / category）`（OPEN 待排期）
