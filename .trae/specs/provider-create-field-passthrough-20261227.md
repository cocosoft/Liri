# Provider 创建字段透传修复方案

- Issue: [#247](https://github.com/cocosoft/Liri/issues/247) `[bug] 新建 Provider 丢失 requiresAuth/category：本地免鉴权供应商被存成需 Key，操作按钮被禁用`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ProviderAPI.ts`
  - `app/tests/ai/providerCreateFields.test.ts`（新增）

## 1. 目标与根因

`ProviderAPI.handleAddProvider` 构造 `createProvider` 参数时遗漏 `requiresAuth` 与 `category`（以及接口支持的 `isActive`/`sortIndex`），导致前端表单/预设里的本地免鉴权设置与分类被丢弃，`ProviderManager.createProvider` 默认 `requires_auth=1`。

**成功标准**：`POST /v1/providers` 透传 `requiresAuth`、`category`（并保留其余已有字段），Ollama/本地 Provider 创建后 `requiresAuth=false`、`category` 正确；现有字段/默认值不回归。

## 2. 实施原则

- 抽出纯映射函数 `toCreateProviderParams(body)` 供 handler 与单测共用；不改 `ProviderManager` 现有逻辑。
- 最小改动；TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/providerCreateFields.test.ts`：
  - 导入 `toCreateProviderParams`，传入含 `name/providerType/baseUrl/apiKey/modelsUrl/headers/notes/icon/iconColor/requiresAuth:false/category:'local-ish'??` 的 body；
  - 断言返回对象保留 `requiresAuth:false`、`category`（类型用合法 ProviderCategory，如 `'third_party'`），并保留原有 name/baseUrl/providerType/apiKey/modelsUrl/notes/icon/iconColor/headers；
  - 缺省 `providerType` 仍回落 `'custom'`；未传 `requiresAuth` 时映射为 undefined（由 ProviderManager 默认 true）。
- 先运行确认失败（导出缺失，RED）。

### Task 2：实现

- `ProviderAPI.ts`：
  - `import type { CreateProviderParams } from '../providers/ProviderManager.js';`
  - 导出 `toCreateProviderParams(body: Record<string, unknown>): CreateProviderParams`，包含现有全部字段 + `requiresAuth` + `category` + `isActive` + `sortIndex`；
  - `handleAddProvider` 使用该函数（移除重复 inline 对象）。

### Task 3：验证与交付

- 运行新测试 + provider 相关回归、`app` typecheck、改动文件 ESLint；提交修复（`Fixes #247`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖新增字段透传与旧字段/默认值不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `body` 非预期类型 | 保持与现有同样 cast 语义（由 API 入参约定） |
| `requiresAuth` 未传时行为变化 | 映射返回 undefined，ProviderManager 仍默认 true，行为不变 |
| category 非法值 | 与 updateProvider 现有 `body.category as ...` 语义一致，不新增校验 |

## 6. 明确不做

- 不改 `ProviderManager.createProvider`（已支持这些字段）。
- 不改 `ProviderEditorModal` / `ProviderFormSchema`。
- 不改 Provider 更新接口（`...rest` 已透传）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #247）
- `ProviderAPI.ts`：导出 `toCreateProviderParams(body)`，完整透传 `requiresAuth`、`category`、`isActive`、`sortIndex` 及原有字段（缺省 providerType 仍回落 custom）；`handleAddProvider` 改用该函数。
- 新增 `providerCreateFields.test.ts` 覆盖 requiresAuth=false/category 透传与缺省回落。
- 验证：后端定向回归 **12 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
