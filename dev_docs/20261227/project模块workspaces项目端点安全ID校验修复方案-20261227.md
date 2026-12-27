# project 模块 workspaces 项目端点安全 projectId 校验修复方案

- Issue:
  - [#1439](https://github.com/cocosoft/Liri/issues/1439) `[bug][project] workspaces-handlers 7 个带 projectId 端点缺少 handler 层 isSafeProjectId 校验`
- 日期：2026-12-27
- 关联文件：
  - `app/src/infrastructure/http/handlers/workspaces-handlers.ts`
  - `app/tests/http/workspaceProjectHandlersValidation.test.ts`

## 1. 目标与根因

workspaces-handlers 中 7 个带 `projectId` 的项目端点无 handler 层 `isSafeProjectId` 校验，只依赖旧路由层；直接调用（或路由遗漏）时 `../evil` 会进入 ProjectStore 的 join 路径方法，存在目录穿越/跨项目读写删除风险。

端点：handleGetProject / handleUpdateProject / handleDeleteProject / handleGetProjectBoard / handleGetProjectRules / handleUpdateProjectRules / handleCreateProjectWorkItem。

**成功标准**：新增与既有实现同口径 `isSafeProjectId`（非空、无 `/`、`\`、`..`）；7 端点入口（读 body/store 前）校验，非法返回 400 `非法 projectId` 且 store 零调用；补测试。

## 2. 实施原则

- 复用 sendBadRequest 统一 400 错误信封；
- safe 校验置于 try 首行（先于 readRequestBody / resolveWorkspacePath / store 调用）；
- 不改旧路由 410 语义与合法请求行为。

## 3. 任务分解

### Task 1（RED）：补测试

`workspaceProjectHandlersValidation.test.ts` fakeStore 增加 get/delete/buildBoard/getRules 调用计数；新增 7 端点以 `../evil` 调用均 400 `error.message='非法 projectId'` 且所有 store 计数为 0。

先运行 `cd app && bun test tests/http/workspaceProjectHandlersValidation.test.ts` 确认 RED（getProject 返回 200 并调用 store）。

### Task 2（GREEN）：实现校验

- workspaces-handlers 新增 isSafeProjectId；7 个 handler try 首行校验。

### Task 3：验证与收尾

- workspace + project 相关测试（93 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例 RED→GREEN；既有 JSON/白名单校验 4 例与 32 文件 93 测试保持通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 id 误拒 | 与 project-artifact-handlers/project-routes 同一判定（/、\、..） |
| upload/update 先读 body 才校验 | safe 校验置于 try 最前，非法不发 readRequestBody |
| 7 端点遗漏 | 测试逐端点断言 400 + store 计数全 0 |

## 6. 明确不做

- 不修改 ProjectStore 方法签名/内部路径逻辑；
- 不恢复废弃旧写路由；
- 不调整错误信封格式。

## 实施结果（2026-12-27）

- `workspaces-handlers.ts`：新增 isSafeProjectId，7 个带 projectId 端点入口统一校验并返回 400 `非法 projectId`。
- 扩展 `workspaceProjectHandlersValidation.test.ts`：fakeStore 计数补全 + 7 端点非法 ID 测试。
- 修复前 RED：getProject 返回 200 且调用 store；修复后 GREEN：7 端点均 400 且所有 store 计数 0。
- 验证：
  - workspace + project 相关测试：93 pass / 0 fail（32 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
