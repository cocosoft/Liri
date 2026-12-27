# project 模块 workspaces 项目路由字段白名单与校验修复方案

- Issue:
  - [#1306](https://github.com/cocosoft/Liri/issues/1306) `[bug][project] workspaces 项目路由 PATCH 无字段白名单可注入 sandboxPath/id，且多端点 JSON/类型校验缺失`
- 日期：2026-12-27
- 关联文件：
  - `app/src/infrastructure/http/handlers/workspaces-handlers.ts`
  - `app/tests/http/workspaceProjectHandlersValidation.test.ts`

## 1. 目标与根因

`/v1/workspaces/:id/projects*` 对应的旧链路 project handler（当前路由写路径已 410 阻断，但导出 handler 仍可被直接调用/未来复用）缺少与 `/v1/projects` 同等的输入校验：

| 端点 | 缺陷 |
|------|------|
| `handleUpdateProject` | 直接透传整个 JSON body 到 `store.update`，可注入 id/workspaceId/sandboxPath/workItemIds 等只读字段；非法字段类型/status 可写入 |
| `handleCreateProject` | 非法 JSON/非对象 500；name/tags/template/description 类型未校验 |
| `handleUpdateProjectRules` | 非法 JSON 500；content 非字符串传 `writeFileSync` 抛 500 |
| `handleCreateProjectWorkItem` | 非法 JSON 500；title/description/type 类型未校验 |
| `handleDecomposeProject` | 非法 JSON/非对象 500 |

**成功标准**：非法 JSON/非对象统一 400；create/update 字段类型与枚举校验，update 仅透传白名单字段；rules 要求 content 字符串；items 校验 title/description/type；decompose 保持 requirements 校验。

## 2. 实施原则

- 新增 `parseJsonObjectBody` / `isStringArray` / `sendBadRequest` 及项目状态、工作项类型枚举常量；
- update 仅复制白名单字段，非法即 400 不调用 store；
- 保留既有 400 错误信封 `{error:{message}}`。

## 3. 任务分解

### Task 1（RED）：新增 handler 测试

`app/tests/http/workspaceProjectHandlersValidation.test.ts`（spyOn CoreAPI + fake store）：
- 5 个写端点非法 JSON 均 400 且 store 零调用；
- create 非字符串 name/tags/template/description 400；
- update 注入 id/sandboxPath/workItemIds 被过滤（仅 name 透传）；非法 status/tags/name/template 400 且不更新；
- rules content 非字符串 400；items title 非字符串/非法 type/description 非字符串 400。

先运行 `cd app && bun test tests/http/workspaceProjectHandlersValidation.test.ts` 确认 RED（4 fail）。

### Task 2（GREEN）：实现修复

- workspaces-handlers 项目相关 5 个端点接入统一解析与校验；update 白名单过滤。

### Task 3：验证与收尾

- workspace + project 相关测试（95 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增 4 例先 RED 后 GREEN；连同 workspace/project 相关测试共 95 pass / 0 fail（32 files）；
- 既有 workspace items CRUD / path input 测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧客户端发送空 body | 空 body 仍按 `{}` 解析，再由必填校验返回明确 400 |
| 未知字段被忽略而非报错 | 与专用 `/v1/projects` 白名单行为一致：只透传允许字段，不写入注入字段 |
| 写路由当前 410 | 本次为 handler 级防御修复，不影响路由 410 语义 |

## 6. 明确不做

- 不恢复已废弃的旧写路由（保持 410）；
- 不改变 workspace 其他非项目端点校验；
- 不调整 ProjectStore 方法签名。

## 实施结果（2026-12-27）

- `workspaces-handlers.ts`：新增项目状态/工作项类型枚举与 JSON 对象解析 helper；createProject 校验 name/description/template/tags；updateProject 白名单过滤 + 类型/枚举校验；updateProjectRules 校验 content 字符串；createProjectWorkItem 校验 title/description/type；decompose 非法 JSON 400。
- 新增 `workspaceProjectHandlersValidation.test.ts`。
- 修复前 RED：新增 4 例失败（非法 JSON 500、字段注入生效、非字符串字段 500/201）。
- 修复后验证：
  - workspace + project 相关测试：95 pass / 0 fail（32 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
