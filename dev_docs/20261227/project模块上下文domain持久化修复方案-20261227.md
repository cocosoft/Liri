# project 模块上下文 domain 持久化修复方案

- Issue:
  - [#1315](https://github.com/cocosoft/Liri/issues/1315) `[bug][project] items.db 项目条目缺少 domain 字段：迁移/保存后项目上下文 domain 丢失`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectItemStore.ts`
  - `packages/service/src/runtime/api/workspaceOpsPorts.ts`
  - `app/src/infrastructure/http/handlers/project-artifact-handlers.ts`
  - `app/tests/project/projectItemStoreMigration.test.ts`
  - `app/tests/http/projectArtifactHandlersEdge.test.ts`

## 1. 目标与根因

项目上下文 `ProjectContext` / `ProjectContextDto` 支持 `domain`（rules.md `## 领域` 分组），但 S2 items.db 链路丢失：

- `ProjectItemStore` 表/模型/upsert 无 domain 列，`migrateFromLegacy` rules 迁移丢弃 `entry.domain`；
- `ProjectItemDto` 无 domain；
- `handleSaveProjectContext` 迁移分支 upsert 忽略 `domainValue`；
- `handleGetProjectContext` 从 items.db 读取不返回 domain。

**成功标准**：
- ProjectItemStore 新增 `domain TEXT`（建表 + ensureColumns 存量库幂等补列），ProjectItem/ItemRow/rowToItem/UPSERT SQL/upsert 参数全链路透传 domain；rules 迁移保留 domain；
- ProjectItemDto 增加可选 domain；saveContext 迁移分支写入 domain；getContext 映射在存在 domain 时返回，无 domain 条目不输出多余字段；
- 存量旧表无 domain 列时 initialize 自动补列并读写正常。

## 2. 实施原则

- 复用既有 ensureColumns 增量补列模式（`['domain','TEXT']`）；
- 响应形状保持：仅当 `item.domain` 真值才 spread domain；
- SUM 迁移产物 summaries/artifacts 保持无 domain。

## 3. 任务分解

### Task 1（RED）：补回归测试

- `projectItemStoreMigration.test.ts`：rules 迁移后上下文 domain='领域' 断言；新增旧表（无 domain 列）initialize 自动补列 upsert/list 正常用例。
- `projectArtifactHandlersEdge.test.ts`：迁移态 saveContext body domain='领域A' → upsert 带 domain；getContext 返回 domain；既有 summary 过滤/无 domain 响应形状不回归。

先运行对应测试确认 RED（domain undefined / upsert 无 domain）。

### Task 2（GREEN）：实现修复

- 表结构/模型/SQL/迁移/端口 DTO/handler 全链路加 domain。

### Task 3：验证与收尾

- project + workspace 相关测试（86 examples）
- 修改文件 ESLint（ProjectItemStore 仅基线既有 complexity warning 47）
- app `tsc --noEmit` 过滤本次相关文件无类型错误；packages/service typecheck 通过
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增/补充用例先 RED 后 GREEN；连同既有测试共 86 pass / 0 fail（30 files）；
- 既有迁移/摘要过滤/无 domain 响应形状不回归；存量库旧 schema 补列已覆盖。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 存量库缺 domain 列 | ensureColumns PRAGMA 探测后 ALTER TABLE ADD COLUMN（幂等） |
| UPSERT 参数/占位符错位 | 同步增加列、占位符与参数，并由迁移/upsert/回读测试覆盖 |
| 无 domain 响应多出 undefined 字段 | 仅 item.domain 存在时输出 domain |

## 6. 明确不做

- 不改变 legacy rules.md 读写格式；
- 不新增 domain 编辑/筛选 UI；
- 不调整 FTS 索引字段（domain 不参与全文检索）。

## 实施结果（2026-12-27）

- `ProjectItemStore.ts`：ProjectItem/ItemRow/rowToItem/建表/ensureColumns/UPSERT SQL/upsert 参数支持 domain；migrateFromLegacy rules 保留 entry.domain。
- `workspaceOpsPorts.ts`：ProjectItemDto 增加可选 domain。
- `project-artifact-handlers.ts`：saveContext 迁移分支 upsert 写入 domainValue；getContext 映射返回存在时的 domain。
- 测试：迁移 domain 断言、旧 schema 补列用例、handler save/get domain round-trip。
- 修复前 RED：迁移及 handler 返回 domain 为 undefined；修复后 GREEN。
- 验证：
  - project + workspace 相关测试：86 pass / 0 fail（30 files）
  - 修改文件 ESLint：0 errors（ProjectItemStore 仅基线既有 complexity warning 47）
  - app `tsc --noEmit` 过滤本次相关文件无类型错误；packages/service typecheck 通过
