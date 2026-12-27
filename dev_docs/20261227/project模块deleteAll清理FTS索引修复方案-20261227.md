# project 模块 deleteAll 清理 FTS 索引修复方案

- Issue:
  - [#1426](https://github.com/cocosoft/Liri/issues/1426) `[bug][project] ProjectItemStore.deleteAll 未清理 FTS5 索引行，残留孤儿数据`
- 日期：2026-12-27
- 关联文件：
  - `app/src/workspace/ProjectItemStore.ts`
  - `app/tests/project/projectItemStoreDeleteAll.test.ts`

## 1. 目标与根因

`ProjectItemStore.deleteAll()` 仅删除主表 `project_items` 行，未同步删除 `project_items_fts` 索引行（与 `delete(id)` 的 FTS 同步处理不一致），导致 FTS 残留孤儿数据、磁盘膨胀；且缺少 otel span/错误处理。

**成功标准**：deleteAll 先删除该项目主表行对应的 FTS 索引行（FTS 不可用时 warn 不阻断），再删除主表行；失败 handleError 并抛出；补 span；测试验证 upsert→search→deleteAll 后 list/search 为空且 FTS 行数为 0。

## 2. 实施原则

- FTS 删除失败仅 warn（与 `_deleteFts` 一致），主表删除失败抛错；
- 增加 `ProjectItemStore.deleteAll` span 与 action deleteAll 错误日志。

## 3. 任务分解

### Task 1（RED）：新增测试

`projectItemStoreDeleteAll.test.ts`：临时 dataDir 下 upsert 条目并验证 search 命中；deleteAll 后 list/search 空；关闭后用 Database 查询 `SELECT COUNT(*) FROM project_items_fts` 期望 0。

先运行 `cd app && bun test tests/project/projectItemStoreDeleteAll.test.ts` 确认 RED（FTS count=1）。

### Task 2（GREEN）：实现同步清理

- deleteAll 先 `DELETE FROM project_items_fts WHERE rowid IN (SELECT rowid FROM project_items WHERE project_id = ?)`，再删除主表行。

### Task 3：验证与收尾

- project + handler 相关测试（92 examples）
- 修改文件 ESLint（ProjectItemStore 仅既有 complexity warning 43）
- app `tsc --noEmit` 过滤本次相关文件无类型错误
- 回填「实施结果」，提交修复并关闭 Issue。

## 4. 质量保证

- 新增用例先 RED 后 GREEN；连同既有 project/handler 测试共 92 pass / 0 fail（32 files）；
- FTS 不可用降级语义保留（主表仍清空）。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| FTS 表缺失/不可用 | 删除失败仅 warn，不阻断主表 deleteAll |
| 子查询行数与原 deleteAll 范围一致 | 均按 project_id 过滤 |
| 失败可观测 | 增加 span + handleError(action deleteAll) |

## 6. 明确不做

- 不改变单条 delete 的 FTS 删除逻辑；
- 不新增对 FTS rebuild 的调用；
- 不修改 search 查询语义。

## 实施结果（2026-12-27）

- `ProjectItemStore.ts`：deleteAll 增加 FTS 行同步删除、otel span 与 handleError。
- 新增 `projectItemStoreDeleteAll.test.ts`。
- 修复前 RED：FTS 表残留 1 行；修复后 GREEN：list/search 空且 FTS count=0。
- 验证：
  - project + handler 相关测试：92 pass / 0 fail（32 files）
  - 修改文件 ESLint：0 errors（ProjectItemStore 仅既有 complexity warning 43）
  - app `tsc --noEmit` 过滤本次相关文件无类型错误
