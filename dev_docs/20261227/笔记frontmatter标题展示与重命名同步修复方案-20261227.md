# 笔记 frontmatter 标题展示与重命名同步修复方案

- Issue: [#1206](https://github.com/cocosoft/Liri/issues/1206) `[bug][notes] Markdown 笔记标题忽略 frontmatter.title，自动沉淀笔记显示带哈希后缀文件名且重命名未同步标题`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`
  - `app/tests/http/notebookFrontmatterTitle.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 自动沉淀笔记显示 `标题-<hash>` 文件名而非 frontmatter.title | `readMarkdownDetail` / `searchNotesInStore` 标题只取 basename |
| 重命名不同步 frontmatter.title | `handleRenameNotebook` 只移动文件不改内容 |

**成功标准**：有 frontmatter.title 的 Markdown 笔记在列表/详情/搜索/摘要显示该标题，无 title 回退文件名；自动沉淀笔记显示干净标题；重命名同步更新已有 frontmatter.title 并保留其它字段/正文。

## 2. 实施原则

- `readMarkdownDetail` 与 `searchNotesInStore` 标题：`frontmatter.title.trim()` 优先，否则 basename；
- 新增 `upsertMarkdownTitle()`：仅当 frontmatter 已存在 `title:` 行时替换其值为新标题，保留其它字段与正文；
- `handleRenameNotebook` 在移动后如有 frontmatter.title 则写回新标题；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookFrontmatterTitle.test.ts`

1. 文件名与 frontmatter.title 不同：列表/详情/搜索/摘要/知识分桶标题使用 frontmatter.title；
2. 无 frontmatter.title 使用文件名；
3. `captureTurnNote` 生成自动沉淀笔记后列表标题等于干净标题（无 hash 后缀）；
4. 重命名含 frontmatter.title 的笔记后 title/文件内容同步更新且其它字段保留；无 title 笔记重命名不新增 title 行。

### Task 2（GREEN）：标题优先 + 重命名同步

- `notebook-store.ts`：`readMarkdownDetail` 优先 frontmatter.title；新增 `upsertMarkdownTitle`；
- `NoteSearch.ts`：搜索标题优先 frontmatter.title；
- `notebook-handlers.ts`：`handleRenameNotebook` 在内容有 title 时写回新标题。

### Task 3：验证

- `cd app && bun test tests/http/notebookFrontmatterTitle.test.ts tests/http/notebookHandlers.security.test.ts tests/http/notebookTagsYaml.test.ts tests/tools/notebookSearch.test.ts tests/memory/noteCapture*.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1206`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖 frontmatter.title/无 title/自动笔记/重命名同步；
- 现有重命名、标签、安全测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 重命名后仍显示旧 frontmatter 标题 | 重命名同步写入 frontmatter.title |
| 无 frontmatter.title 的重命名被添加 title 行 | 仅已有 title 行时替换 |

## 6. 明确不做

- 不为无 frontmatter 的 Markdown 新增 frontmatter；
- 不改 notebook `.ipynb` 标题逻辑。

## 7. 实施结果

- 方案提交：`c594b0a60 docs(notes): add fifth-round fix plans for issues 1204-1208`
- 修复提交：`69ec42f1c fix(notes): atomic settings, block tags, frontmatter titles, and case-only rename`（`Fixes #1206`，同提交含 #1204/#1205/#1207）
- 变更文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`：`readMarkdownDetail` 标题优先 `frontmatter.title.trim()`；新增 `upsertMarkdownTitle`（已有 title 行时替换）；
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`：`searchNotesInStore` 标题优先 frontmatter.title；
  - `app/src/infrastructure/http/handlers/notebook-handlers.ts`：`handleRenameNotebook` 同步写入已有 frontmatter title；
  - `app/tests/http/notebookFrontmatterTitle.test.ts`：新增 2 个回归测试（标题来源/搜索/摘要/自动笔记/重命名同步）。
- 测试（先 RED 后 GREEN）：RED 2 fail；GREEN 2 pass；全量笔记相关 app 测试 29 文件 140 pass / 0 fail。
- 验证：目标文件 ESLint 0 error；app typecheck 改动文件无错误。
- Issue 已关闭。
