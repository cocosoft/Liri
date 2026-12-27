# NotesPage 搜索状态同步修复方案

- Issue: [#1324](https://github.com/cocosoft/Liri/issues/1324) `[bug][notes] 搜索状态下删除/变更笔记后旧搜索结果仍留在列表`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `client/src/components/views/NotesPage.tsx`
  - `client/src/tests/notesPageSearchDelete.test.tsx`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 搜索命中后删除笔记，旧 `searchHits` 仍使已删除笔记显示在列表 | 搜索 effect 仅依赖 search/scopeFilter/tagFilter，不感知 notes 变化 |

**成功标准**：notes 列表变化后旧 searchHits 立即失效并重新防抖搜索；删除后旧命中不再显示。

## 2. 实施原则

- 搜索 effect 依赖加入 `notes`：notes 变化时 effect 执行 `setSearchHits(null)` 并重新防抖请求；
- 保持 250ms 防抖、cancelled 清理、失败本地过滤回退；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notesPageSearchDelete.test.tsx`

- 初始笔记 A；搜索 "A" 返回 [A]；
- 勾选 A 批量删除成功（searchNotes 后续返回 []）；
- 断言 A 不再出现在列表。

### Task 2（GREEN）：搜索依赖 notes

修改 `NotesPage.tsx` 搜索 effect 依赖。

### Task 3：验证

- `cd client && bun run test src/tests/notesPageSearchDelete.test.tsx src/tests/notesPage.test.tsx src/tests/notesPageRefresh.test.tsx`
- `client` typecheck / 目标文件 ESLint
- 提交修复（`Fixes #1324`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖搜索命中后删除旧命中清除；
- 现有搜索/筛选/删除测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| notes 变化触发重复搜索 | 防抖 250ms + cancelled 取消旧请求；不修改 notes，无循环 |

## 6. 明确不做

- 不改服务端搜索实现；
- 不改搜索提示文案。

## 7. 实施结果

- 方案提交：`f68f9f5ba docs(notes): add round-eleven fix plans for issues 1323-1325`
- 修复提交：`9d4ab68eb fix(notes): refresh search hits on list changes and guard restored snapshot history`（`Fixes #1324`，同提交含 #1325）
- 变更文件：
  - `client/src/components/views/NotesPage.tsx`：搜索 effect 依赖加入 notes，列表变化清空旧 searchHits 并重新防抖搜索；
  - `client/src/tests/notesPageSearchDelete.test.tsx`：新增 1 个回归测试（搜索命中后删除笔记，旧命中不再显示）。
- 测试（先 RED 后 GREEN）：GREEN 1 pass（加强用例确保搜索结果态生效）；client 笔记相关 16 文件 34 pass / 0 fail；全量 app 39 文件 153 pass / 0 fail。
- 验证：client 目标文件 ESLint 0 error、client typecheck 通过；app typecheck 改动文件无错误。
- Issue 已关闭。
