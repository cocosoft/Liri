# project 模块需求证据 requirementId 持久化修复方案

- Issue:
  - [#1406](https://github.com/cocosoft/Liri/issues/1406) `[bug][project] items.db 产物缺少 requirementId：迁移态交付物与需求证据关联丢失`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectItemStore.ts`
  - `packages/service/src/runtime/api/workspaceOpsPorts.ts`
  - `packages/service/src/runtime/api/projectOpsPorts.ts`
  - `packages/project/src/project/projectWorkspacePorts.ts`
  - `packages/project/src/project/ImplicitEngineHook.ts`
  - `packages/project/src/project/RequirementTracker.ts`
  - `packages/project/src/project/ProjectArtifactStore.ts`
  - `app/src/infrastructure/http/handlers/project-artifact-handlers.ts`
  - `app/tests/project/projectItemStoreMigration.test.ts`
  - `app/tests/project/implicitEngineHookDedupe.test.ts`
  - `app/tests/project/requirementTrackerDualStore.test.ts`

## 1. 目标与根因

需求证据映射 `requirementId` 在 S2 items.db 链路完全丢失：
- ProjectItemStore 表/模型/upsert/migrateFromLegacy artifacts 无 requirementId；
- ProjectItemDto/ProjectItemBriefDto/ProjectItemRecordLike/ProjectItemWriteInput 无字段；
- ImplicitEngineHook.persist 迁移分支 upsert deliverables 未写 requirementId（legacy 分支有）；
- RequirementTracker.loadArtifacts 读取 items.db 固写 `requirementId: undefined`。

结果迁移后/新项目交付物与需求显式关联丢失，仅能靠 8 字片段匹配，内容不含片段即误判 covered=false。

**成功标准**：
- ProjectItemStore 增 `requirement_id TEXT`（CREATE TABLE + ensureColumns 存量库幂等补列），全链路模型/rowToItem/UPSERT/参数/迁移透传 requirementId；
- 端口类型与 legacy ProjectArtifactStore/ProjectArtifactDto 支持可选 requirementId；
- 迁移态 persist 产物写 primaryRequirementId；RequirementTracker 从 items.db 读取 requirementId；handler 保存/列出 artifacts 透传 requirementId；
- 补测试：迁移保留 requirementId、items.db 显式 requirementId 覆盖（无需片段）、迁移态 persist 产物带 requirementId。

## 2. 实施原则

- 复用 domain 补列模式；
- 新增 `optionalString` helper 简化迁移 artifacts 可选字符串字段映射（同时降低 migrateFromLegacy 复杂度）；
- 响应/存储仅在 requirementId 存在时输出/写入内容字段，保持既有形状。

## 3. 任务分解

### Task 1（RED）：补回归测试

- `projectItemStoreMigration.test.ts`：a1 fixture 增 `requirementId:'req_legacy01'` 并在 toMatchObject 断言。
- `implicitEngineHookDedupe.test.ts`：新增迁移态 persist 目标+产出后 itemStore artifact.requirementId 等于注册需求 id。
- `requirementTrackerDualStore.test.ts`：新增 items.db 产物仅 requirementId 匹配（标题/内容完全无关）时 covered=true。

确认 RED（3 fail：requirementId undefined / covered=false）。

### Task 2（GREEN）：实现全链路透传

- ProjectItemStore 增列+ensureColumns+SQL/参数+迁移保留；端口 DTO/接口增可选字段；
- ImplicitEngineHook 迁移分支 upsert 写 requirementId；
- RequirementTracker 读取 items.db 透传 requirementId；
- ProjectArtifactStore/ProjectArtifactDto/handler 保存与读取透传 requirementId。

### Task 3：验证与收尾

- project + handler 相关测试（90 examples）
- `packages/service`、`packages/project` typecheck 通过
- 修改文件 ESLint（ProjectItemStore 仅既有 complexity warning，43 < 原 47）
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增/补充测试先 RED 后 GREEN；连同既有测试共 90 pass / 0 fail（30 files）；
- 既有 fragments 覆盖、摘要过滤、domain 与迁移用例保持通过；存量旧 schema 补列测试仍通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 存量 items.db 无 requirement_id | ensureColumns PRAGMA 探测 + ALTER TABLE ADD COLUMN |
| 迁移态产物关联为空 | legacy 分支与迁移分支统一写 primaryRequirementId |
| handler/API 形状变化 | requirementId 可选，仅存在时输出；saveArtifact 校验为字符串 |

## 6. 明确不做

- 不新增需求覆盖率 API/UI（另见 enhancement #1044）；
- 不改变 requirementId 生成算法/内容去重语义；
- 不改造 FTS 索引字段。

## 实施结果（2026-12-27）

- `ProjectItemStore.ts`：新增 requirement_id 列（建表/ensureColumns/模型/rowToItem/UPSERT 参数），迁移 artifacts 保留 requirementId；新增 optionalString helper 简化字段映射。
- 端口与 DTO：workspaceOpsPorts（ProjectItemDto/ProjectItemBriefDto）、projectOpsPorts（ProjectArtifactDto）、projectWorkspacePorts（Record/WriteInput）增可选 requirementId。
- `ImplicitEngineHook.ts` 迁移分支 upsert 写 primaryRequirementId；`RequirementTracker.ts` 读取 items.db 透传 requirementId；`ProjectArtifactStore.ts` 类型/校验支持 requirementId；handler 保存/列出 artifacts 透传 requirementId。
- 修复前 RED：3 例失败（迁移 requirementId 丢失、persist 产物无 requirementId、覆盖误判 false）；修复后 GREEN。
- 验证：
  - project + handler 相关测试：90 pass / 0 fail（30 files）
  - `packages/service`、`packages/project` typecheck：通过
  - 修改文件 ESLint：0 errors（ProjectItemStore migrateFromLegacy 仅既有 complexity warning 43，较原 47 降低）
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
