# 知识库 WikiLinter frontmatter 校验修复方案

- Issue: [#1247](https://github.com/cocosoft/Liri/issues/1247) `[bug] WikiLinter missing-frontmatter 未严格校验首行与闭合分隔符导致漏报`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterMissingFrontmatter.test.ts`

## 目标

1. 首行严格为 `---`，否则报缺少 frontmatter（含 `---foo`/正文开头）。
2. 必须有第二行独立闭合 `---`，否则报未正确闭合。

## 方案

### Task 1（TDD）：按行校验

- `checkMissingFrontmatter` 中替换逻辑：
```
const trimmed = content.trim();
const lines = trimmed.split(/\r?\n/);
if (
  lines.length === 0 ||
  lines[0]?.trim() !== '---'
) {
  push missing-frontmatter '缺少 frontmatter（未以 --- 开头）';
} else if (!lines.slice(1).some((line) => line.trim() === '---')) {
  push missing-frontmatter '页面 "${file}" 的 frontmatter 未正确闭合';
}
```
- 保留 rule/severity/file 一致消息结构。

### 测试

新增 `app/tests/knowledge/wikiLinterMissingFrontmatter.test.ts`（临时 wiki，只取 missing-frontmatter 规则）：

1. 写 bad-unclosed.md `---\ntitle: Broken\nbody`、bad-open.md `# No FM\nbody`、bad-delim.md `---foo\ntitle: X\n---\nbody`、good.md `---\ntitle: Good\n---\nbody`；
2. run 后按 file 统计：bad-unclosed 报“未正确闭合”1 条（旧实现0）；bad-open 报缺少1；bad-delim 报缺少1（旧实现0）；good 0 条。

## 验收标准

- 首行/闭合严格校验，坏文档不漏报、正常 frontmatter 不误报；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1247`。

## 实施结果（2026-12-27）

- WikiLinter.checkMissingFrontmatter 按行严格校验：首行 trim 必须为 '---'（`---foo` 等报缺少 frontmatter），第 2 行起必须存在 trim 为 '---' 的闭合行（无闭合报未正确闭合）；正常 frontmatter 不误报。
- 新增 `app/tests/knowledge/wikiLinterMissingFrontmatter.test.ts`（1 pass）。
- 关联 issue：#1247（提交 `Fixes #1247` 后关闭）。

