# NoteSearch 来源标签归一化修复方案

- Issue: [#1316](https://github.com/cocosoft/Liri/issues/1316) `[bug][notes] NoteSearch 的 source/scope/tags 未复用归一化逻辑，与列表/详情不一致`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `packages/tool-code/src/tool-code/notebook/noteMetadata.ts`（新增）
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`
  - `packages/tool-code/src/tool-code/notebook/index.ts`
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `app/tests/http/notebookSearchNormalization.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 搜索结果的 source/scope/tags 与列表/详情不一致 | NoteSearch 未复用 normalizeNoteSource/Scope/Tags；parseInlineTags 额外剥离 `#` |

**成功标准**：笔记与 Markdown 的 source/scope/tags 在列表/详情/搜索完全一致。

## 2. 实施原则

- 新建 tool-code 共享模块 `noteMetadata.ts`（从 notebook/index.ts 导出）：
  - `normalizeNoteSourceValue` 白名单 manual/quick-note/chat-save/auto-memory/import，否则 manual；
  - `normalizeNoteScopeValue` user/workspace/session，否则 user；
  - `normalizeNoteTagValues` 与后端 normalizeNoteTags 相同（数组/字符串拆分、去控制字符、去引号、≤32 字符、大小写不敏感去重、≤20 个）；
- `notebook-store.ts` 的 normalizeNoteSource/Scope/Tags 委托共享实现，保持导出与行为不变；
- `NoteSearch.ts` 使用共享归一化，Markdown tags 解析括号后走 `normalizeNoteTagValues`（保留 `#` 行为与后端一致）；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookSearchNormalization.test.ts`

- 写入 legacy.ipynb（liriSource bogus-source、liriScope weird-scope、liriTags [" 工作 ","","dup","dup"]）与 md.md（source bogus-md、scope weird、tags ["#foo"," 工作 ","","工作"]）；
- 断言列表与 `searchNotesInStore` 对两条笔记的 source/scope/tags 完全一致。

### Task 2（GREEN）：共享归一化模块

新增 noteMetadata.ts，NoteSearch 与 notebook-store 接入。

### Task 3：验证

- `cd app && bun test tests/http/notebookSearchNormalization.test.ts tests/tools/notebookSearch.test.ts tests/http/notebookQuickNoteSource.test.ts tests/http/notebookTagsYaml.test.ts tests/http/notebookBlockTags.test.ts`
- `packages/tool-code` / app 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1316`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖非法 source/scope、未归一化 tags、`#` 标签；
- 现有搜索/标签测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 后端标签行为被改变 | store 委托函数保持 normalizeNoteTags 原逻辑；测试覆盖 |

## 6. 明确不做

- 不改标签写入格式/数量限制；
- 不改变搜索排序/片段逻辑。

## 7. 实施结果

- 方案提交：`28e9695cd docs(notes): add round-ten fix plans for issues 1316-1318`
- 修复提交：`7a6d87054 fix(notes): share metadata normalization across lists and note search`（`Fixes #1316`）
- 变更文件：
  - 新增 `packages/tool-code/src/tool-code/notebook/noteMetadata.ts`（normalizeNoteSourceValue/ScopeValue/TagValues）并从 notebook/index.ts 导出；
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`：笔记与 Markdown 的 source/scope/tags 统一使用共享归一化，Markdown tags 不再额外剥离 #；
  - `app/src/infrastructure/http/handlers/notebook-store.ts`：normalizeNoteSource/Scope/Tags 委托共享实现，保持行为；
  - `app/tests/http/notebookSearchNormalization.test.ts`：新增 1 个回归测试（legacy ipynb/md 的列表与搜索 source/scope/tags 一致）。
- 测试（先 RED 后 GREEN）：RED 1 fail；GREEN 1 pass；全量笔记相关 app 测试 38 文件 152 pass / 0 fail。
- 验证：目标文件 ESLint 0 error；app/tool-code 相关 typecheck 无改动文件错误。
- Issue 已关闭。
