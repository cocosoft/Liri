# Provider 写接口后端输入校验修复方案

- Issue: [#1202](https://github.com/cocosoft/Liri/issues/1202) `[bug] Provider 创建/更新 API 缺少输入校验：空 name/baseUrl 与非法字段可入库或 500`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/providerPayloadValidation.ts`（新增）
  - `app/src/ai/api/ProviderAPI.ts`
  - `app/tests/ai/providerPayloadValidation.test.ts`（新增）

## 1. 目标与根因

`ProviderAPI` 创建/更新处理器直接强转 body：name/baseUrl 可空、类型字段可非字符串/布尔/数字/对象，入库或触发 500；前端 #1182 不能替代后端入口校验。

**成功标准**：
- 纯校验 `validateProviderCreatePayload` / `validateProviderUpdatePayload`：
  - 顶层对象；
  - 字符串字段 name/providerType/baseUrl/modelsUrl/notes/icon/iconColor/category 若提供必须 string；
  - create：name、baseUrl trim 非空，providerType 若非空否则缺省由 handler 回落 custom；apiKey 若提供必须 string（不允许 null）；update：apiKey 允许 `string | null`；
  - isActive/requiresAuth 若提供 boolean；sortIndex 若提供整数；headers 若提供 plain object 且值为 string；update expectedRevision 若提供非负整数；
  - 返回仅已知字段 payload；非法 `{ok:false,message}`。
- `ProviderAPI` 创建/更新解析 body 后先校验，失败 400 且早于 createProvider/updateProvider；成功使用校验 payload；保留 stale write 409 / validation 400 状态映射。
- 单测 + 源码接线测试锁定；既有 provider 测试回归。

## 2. 实施原则

- 校验独立纯模块；handler 仅接线；TDD 先行；保留 `toCreateProviderParams` 导出兼容既有测试。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/providerPayloadValidation.test.ts`：
  - 导入两个 validator（不存在 ⇒ RED）；
  - create 非法：null/数组、缺失/空白 name 或 baseUrl、非字符串字段、非布尔 isActive/requiresAuth、非整数 sortIndex、headers 非法、非字符串 apiKey/null apiKey ⇒ `ok:false`；
  - create 合法最小/完整：trim name/baseUrl/providerType，仅已知字段；
  - update：空对象合法；apiKey:null 合法；name/baseUrl 空白、非字符串字段、非整数 expectedRevision/负数、非字符串 apiKey ⇒ `ok:false`；
  - 源码接线：handleAddProvider 块含 `validateProviderCreatePayload(body)` + `sendError(res, validation.message, 400)` 且早于 `createProvider(`；handleUpdateProvider 块含 `validateProviderUpdatePayload(body)` + fail 400 且早于 `updateProvider(`。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `providerPayloadValidation.ts`：`ProviderWritePayload` 接口、`validateProviderCreatePayload`、`validateProviderUpdatePayload`、内部 `validateCommonFields`（字符串/布尔/sortIndex/apiKey/headers）、plain object 判定。
- `ProviderAPI.ts`：
  - import validators + `UpdateProviderParams` 类型；
  - `handleAddProvider`：parseBody 后立即校验，失败 400 return；成功 `createProvider({ ...payload, providerType: (payload.providerType || 'custom'), apiKey: payload.apiKey ?? undefined } as CreateProviderParams)`；
  - `handleUpdateProvider`：parseBody 后校验（含 expectedRevision），失败 400 return；解构 expectedRevision 后 `updateProvider(id, { ...rest, expectedRevision } as UpdateProviderParams)`，保留既有 409/400/500 处理。

### Task 3：验证与交付

- 运行 `providerPayloadValidation` + `providerCreateFields`、`providerErrorStatus`、`providerMutationAtomicity`、`providerExactModelMapping`、`modelMutationValidation`、`appConfigApiValidation`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1202`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯校验覆盖所有字段类型与 create/update 差异；接线测试锁定 400 早于持久化。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 既有预设/编辑表单字段 | 已知字段均为 string/boolean/number/null，校验通过；name/baseUrl trim 归一 |
| create apiKey null | create 拒绝 null（与契约 apiKey?: string 一致）；update 允许 null（清除凭据） |
| providerType 缺省 | handler 保留缺省 custom；显式传空串拒绝 |
| expectedRevision 类型 | 仅接受非负整数，非法 400；合法仍传 ProviderManager 触发 409 乐观锁 |
| headers 既有对象 | 仅允许 plain object 且 string 值；缺省不写 |

## 6. 明确不做

- 不改 ProviderManager/DB schema。
- 不改 provider 状态/测试/模型拉取接口。
- 不改前端 ProviderEditorModal（#1182 已完成）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1202）
- 新增 `providerPayloadValidation.ts`：`validateProviderCreatePayload`/`validateProviderUpdatePayload` 校验顶层对象、字符串字段、布尔字段、sortIndex 整数、apiKey（create 仅 string；update string|null）、headers 字符串键值对象、create 必填 name/baseUrl 与 providerType 非空、update expectedRevision 非负整数；返回仅已知字段 payload。
- `ProviderAPI.ts`：handleAddProvider / handleUpdateProvider 解析 body 后先校验，失败 400 且早于 createProvider/updateProvider；成功使用校验 payload（create providerType 缺省 custom，update 透传 expectedRevision 保留 409 乐观锁）。
- 新增 `providerPayloadValidation.test.ts` 覆盖 create/update 边界与 handler 接线。
- 验证：Provider 定向回归 **26 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
