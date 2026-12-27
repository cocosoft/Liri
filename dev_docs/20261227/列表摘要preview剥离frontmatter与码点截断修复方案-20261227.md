# 列表摘要 preview 剥离 frontmatter 与码点截断修复方案

- Issue: [#1355](https://github.com/cocosoft/Liri/issues/1355) `[bug][notes] 列表摘要 preview 包含 Markdown frontmatter，且按 UTF-16 截断可能劈开 emoji`
- 日期：2026-12-27
- 状态：已完成
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `app/tests/http/notebookPreviewSummary.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| Markdown 列表摘要 preview 展示 frontmatter 元数据文本 | readMarkdownDetail 对完整文件内容（含 frontmatter）生成 preview |
| preview 按 UTF-16 `.slice(0,120)` 截断，边界 emoji 被劈开 | toSummary / readMarkdownDetail 使用 code unit slice |

**成功标准**：Markdown preview 只包含正文；Markdown/notebook 摘要按码点截断 120，边界 emoji 完整。

## 2. 实施原则

- 新增 `stripMarkdownFrontmatter(content)`（`---` 起始且存在 `\n---` 闭合时剥离 frontmatter 与其后换行）；
- 新增 `truncatePreview(text, max=120)`：`Array.from(text).slice(0, max).join('')`；
- `readMarkdownDetail` preview 先剥离 frontmatter 再按原字符清理规则处理并码点截断；
- `toSummary` preview 使用码点截断；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookPreviewSummary.test.ts`

- 带 frontmatter 的 Markdown 摘要 preview 仅含正文，无 `title:`/`source:`/`tags:`；
- `'a'.repeat(119)+'😀'` 的 Markdown 与 `'b'.repeat(119)+'😀'` 的 notebook 摘要 preview 保留完整 emoji、无替换符/孤立代理项。

### Task 2（GREEN）：剥离 frontmatter + 码点截断

修改 notebook-store.ts。

### Task 3：验证

- `cd app && bun test tests/http/notebookPreviewSummary.test.ts tests/http/notebookStaleCache.test.ts tests/http/notebookHandlers.security.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1355`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖 frontmatter 剥离与两类摘要 emoji 边界；
- 现有缓存/安全测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| frontmatter 解析边界差异 | 与 readMarkdownDetail 相同 `startsWith('---')` + `indexOf('\n---')` 判定；未闭合按正文处理 |

## 6. 明确不做

- 不改详情 content（仍含完整 frontmatter 供编辑）；
- 不改搜索正文匹配逻辑。

## 7. 实施结果

- 方案提交：`502fff8e3 docs(notes): add round-twenty fix plan for issue 1355`
- 修复提交：`85782d7d6 fix(notes): strip markdown frontmatter from preview and truncate preview by code point`（`Fixes #1355`）
- 变更文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`：新增 stripMarkdownFrontmatter / truncatePreview；readMarkdownDetail preview 剥离 frontmatter 后码点截断，toSummary preview 码点截断；
  - `app/tests/http/notebookPreviewSummary.test.ts`：新增 1 个回归测试（frontmatter 不进入 preview；Markdown/notebook 119 字符 + emoji 摘要保留完整 emoji）。
- 测试（先 RED 后 GREEN）：RED 1 fail（preview 含 title:/source:/tags:）；GREEN 1 pass；全量 app 测试 47 文件 161 pass / 0 fail；client 30 文件 52 pass / 0 fail。
- 验证：目标文件 ESLint 0 error；app typecheck 改动文件无错误；client typecheck 通过。
- Issue 已关闭。
