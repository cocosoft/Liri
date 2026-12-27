# 搜索片段与 notesContext 代理对安全截断修复方案

- Issue: [#1361](https://github.com/cocosoft/Liri/issues/1361) `[bug][notes] 笔记搜索片段与 notesContext 截断按 UTF-16 可能劈开 emoji`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`
  - `app/src/context/promptSections/builtinSections.ts`
  - `app/tests/tools/notebookSearchEmojiSnippet.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 搜索片段边界落在 emoji 中间产生孤立代理项 | noteSearchSnippet 直接 content.slice(start,end) 未对齐代理对 |
| notesContext snippet/prompt 预算截断可能劈开 emoji | 直接 .slice(0,140)/.slice(0,MAX_CHARS) 按 UTF-16 单位 |

**成功标准**：搜索片段起止边界与 notesContext 截断均不产生孤立代理项，片段包含完整 emoji，预算长度不超过上限。

## 2. 实施原则

- NoteSearch 导出 `truncateTextSafe(text, max)`：按 UTF-16 长度上限截断，若 max 边界切在高代理项则回退 1 单位；
- `noteSearchSnippet`：
  - start 落在低代理项时回退 1；
  - end 前一字符为高代理项时前进 1 纳入低代理项；
- notesContext 动态导入 `truncateTextSafe`，用于 snippet(140) 与整段预算(1200)；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookSearchEmojiSnippet.test.ts`

- 起点边界劈开 emoji：snippet 以 `…😀` 开头（完整 emoji）；
- 终点边界劈开 emoji：snippet 包含完整 emoji 结尾；
- `truncateTextSafe` max 边界在高代理项时回退，长度不超过 max。

### Task 2（GREEN）：安全截断

修改 NoteSearch.ts 与 builtinSections.ts。

### Task 3：验证

- `cd app && bun test tests/tools/notebookSearchEmojiSnippet.test.ts tests/tools/notebookSearch.test.ts tests/context/notesContextSection.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1361`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖片段起止边界与 helper 边界；
- 现有搜索/notesContext 测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| notesContext 预算长度变化 | helper 保持 UTF-16 length <= max，现有 <=1300 测试通过 |

## 6. 明确不做

- 不改搜索上下文 40/60 数值；
- 不改 MAX_CHARS 1200 数值。

## 7. 实施结果

- 方案提交：`1df29b480 docs(notes): add round-twenty-one fix plans for issues 1360-1361`
- 修复提交：`a55b8bccd fix(notes): avoid splitting surrogates in note search snippets and context budget`（`Fixes #1361`）
- 变更文件：
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`：新增 truncateTextSafe；noteSearchSnippet 起点低代理项回退/终点高代理项前进；
  - `app/src/context/promptSections/builtinSections.ts`：notesContext snippet 与 MAX_CHARS 预算截断改用 truncateTextSafe；
  - `app/tests/tools/notebookSearchEmojiSnippet.test.ts`：新增 2 个回归测试（片段起止边界完整 emoji、truncateTextSafe 边界回退且长度 <= max）。
- 测试（先 RED 后 GREEN）：RED 2 fail；GREEN 2 pass；全量 app 49 文件 164 pass / 0 fail；client 30 文件 52 pass（未改客户端）。
- 验证：目标文件 ESLint 0 error；app typecheck 改动文件无错误。
- Issue 已关闭。
