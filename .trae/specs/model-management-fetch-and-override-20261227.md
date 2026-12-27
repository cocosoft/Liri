# 模型管理获取失败反馈与特殊模型 ID 覆盖键修复方案

- Issue: [#134](https://github.com/cocosoft/Liri/issues/134) `[bug] 模型管理边界缺陷：获取可用模型失败无反馈 + 含特殊字符模型 ID 的图片预算覆盖失效`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/i18n/locales/zh/settings.ts`
  - `client/src/i18n/locales/en/settings.ts`
  - `app/src/ai/models/modelImageLimits.ts`
  - `client/src/components/modelAdmin/ModelMetaEditor.tsx`
  - `client/src/services/modelAdminService.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 「获取可用模型列表」失败无反馈 | `ModelPage.handleFetchModels` 忽略 `{ error }` 返回值且 catch 静默 |
| 含 `:` `/` 模型 ID 图片预算覆盖失效 | 写入键经 `encodeURIComponent(modelId)` 编码，读取/加载/删除仍按原始 modelId 匹配 |

**成功标准**：获取模型失败时能 toast 出明确错误；含冒号/斜杠模型名的图片预算覆盖可写入、运行期可读取、弹窗可回显、可删除。

## 2. 实施原则

- 最小外科修改；复用既有 toast/i18n/config 服务，不新增端点/表结构。
- TDD：先写失败测试（含编码键用例与错误分支接线测试）。

## 3. 任务分解

### Task 1：获取模型失败反馈（前端）

- 测试：新增 `client/src/tests/modelPageFetchErrorWiring.test.ts`
  - `handleFetchModels` 包含 `"error" in result` 分支与 `toastError`，catch 不再静默；
  - `settings` zh/en 均存在 `modelFetchFailed` 文案。
- 实现：
  - `ModelPage.handleFetchModels`：`result` 含 error 时 toast `modelFetchFailed`；catch 也 toast；deps 加 `t`；
  - `zh/settings.ts` / `en/settings.ts` 增加 `modelFetchFailed`。

### Task 2：特殊字符模型 ID 覆盖键兼容（前后端）

- 测试：
  - `app/tests/tools/visionModelImageLimits.test.ts`：`resolveModelImageOverride` 支持 `qwen3-vl:latest` 的 `%3A` 编码键与 `registry.ollama.ai/library/...` 的 `%2F` 编码键；同时不串值；
  - `client/src/services/__tests__/modelAdminService.test.ts`：`deleteModelOverride('qwen3-vl:latest')` 删除 `%3A` 编码键；
  - `client/src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`：配置文件含 `%3A` 编码键时回显到图片预算输入框。
- 实现：
  - `modelImageLimits.resolveModelImageOverride`：匹配原始与 `encodeURIComponent(modelId)` 两种前缀；嵌套回退也兼容两者；
  - `modelAdminService.deleteModelOverride`：匹配原始与编码两种 exact/prefix 键；
  - `ModelMetaEditor` 加载图片覆盖：匹配原始与编码两种前缀。

### Task 3：验证与交付

- 运行后端/前端定向测试、`app`/`client` typecheck、改动文件 ESLint、`lint:models`。
- 提交修复（`Fixes #134`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 编码键测试覆盖 `:` 与 `/` 两类特殊字符，并验证相近模型不串值。
- 错误分支接线测试防止再次静默吞错。
- 中文/英文文案键同批补齐，满足 i18n 键一致性。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 原始/编码键同时存在 | 读取收集时按字段覆盖，不改变解析语义；删除两种都清 |
| encodeURIComponent 与原始一致时重复前缀 | 用 Set 去重 |
| 获取模型错误 toast 与页面其他错误条重复 | 仅失败时弹出，用户可感知；不改变成功流程 |

## 6. 明确不做

- 不改 `ModelFetcher` 失败文案/重试策略。
- 不迁移历史配置键（兼容读取已有两种形态即可）。
- 不改 `/v1/config` 通用键语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #134）
- 获取模型失败反馈：`ModelPage.handleFetchModels` 处理 `"error" in result` 与 catch，统一 `toastError` 展示 `settings.modelFetchFailed`；zh/en 文案键同批补齐；deps 补 `t`。
- 特殊字符模型 ID 覆盖键兼容：
  - `modelImageLimits.resolveModelImageOverride` 同时匹配原始与 `encodeURIComponent(modelId)` 两种扁平键前缀，嵌套回退也兼容两者；
  - `modelAdminService.deleteModelOverride` 同时匹配原始与编码的 exact/prefix 键；
  - `ModelMetaEditor` 加载图片覆盖同时匹配原始与编码前缀。
- 验证：
  - 后端定向测试（`visionModelImageLimits` / `visionBoundary` / `modelManagementEditContract` / `modelPricingUpsert`）→ **54 pass / 0 fail**；
  - 前端定向测试（8 个模型管理测试文件）→ **34 pass / 0 fail**；i18n 键一致/覆盖测试 → **6 pass / 0 fail**；
  - `app` / `client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅剩 1 条既有 hook warning）。
