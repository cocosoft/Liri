# project 模块项目 ID 纵深校验修复方案

- Issue:
  - [#1287](https://github.com/cocosoft/Liri/issues/1287) `[bug][project] project-artifact-handlers 6 个端点缺少 handler 层 isSafeProjectId 纵深校验`
- 日期：2026-12-27
- 关联文件：
  - `app/src/infrastructure/http/handlers/project-artifact-handlers.ts`
  - `app/tests/http/projectArtifactHandlersSafeId.test.ts`

## 1. 目标与根因

`project-artifact-handlers.ts` 中部分端点已做 handler 层 `isSafeProjectId(projectId)` 校验，但以下 6 个端点只依赖路由层校验，直接调用/绕过路由时会带非法 projectId 进入 `ProjectStore.get()`（内部 join 路径）或文件读写：

- `handleListArtifacts`
- `handleEngineHook`
- `handleGetSummaries`
- `handleDeleteProjectFile`
- `handleListProjectFiles`
- `handleUploadProjectFile`

**成功标准**：6 个端点入口均先校验 `isSafeProjectId`，非法统一返回 400 `{error:'非法 projectId'}` 且不触碰 ProjectStore/文件系统；合法 projectId 行为不变。

## 2. 实施原则

- 在各 handler 入口（读取请求体/查询存储/磁盘前）加入统一 safe 校验；
- 不改变路由层既有校验与合法行为。

## 3. 任务分解

### Task 1（RED）：新增 handler 测试

`app/tests/http/projectArtifactHandlersSafeId.test.ts`（spyOn CoreAPI，记录 store.get 调用次数）：6 个端点以 `../evil` 调用均返回 400 `非法 projectId` 且 storeGetCalls=0。

先运行 `cd app && bun test tests/http/projectArtifactHandlersSafeId.test.ts` 确认 RED（listArtifacts 返回 404 且触碰存储）。

### Task 2（GREEN）：实现修复

6 个端点入口添加 `isSafeProjectId(projectId)` → 400。

### Task 3：验证与收尾

- 相关 handler + tests/project 全量（77 examples）
- 修改文件 ESLint 0 errors / 0 warnings
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增测试修复前 RED、修复后 GREEN；连同既有 project 测试共 77 pass / 0 fail（28 files）；
- 合法项目读写路径不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 projectId 含特殊字符被误拒 | 复用既有 `isSafeProjectId` 同一判定（/、\、..） |
| 上传端点先读 body 再校验 | safe 校验置于 try 内最前、readBody 之前 |

## 6. 明确不做

- 不修改路由层 projectId 校验；
- 不新增 projectId 字符白名单规则。

## 实施结果（2026-12-27）

- `project-artifact-handlers.ts`：上述 6 个端点入口增加 `isSafeProjectId` 校验，非法返回 400 且不触碰存储。
- 新增 `projectArtifactHandlersSafeId.test.ts`。
- 修复前 RED：listArtifacts 等返回 404/触碰存储；修复后 GREEN：6 端点均 400 且 store.get 调用 0。
- 修复后验证：
  - 相关 handler + tests/project：77 pass / 0 fail（28 files）
  - 修改文件 ESLint：0 errors / 0 warnings
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
