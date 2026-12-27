# 知识库 WikiLinter 断链代码块剥离修复方案

- Issue: [#1263](https://github.com/cocosoft/Liri/issues/1263) `[bug] WikiLinter broken-links 未剥离代码块/行内代码误报断链`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterBrokenLinksCode.test.ts`

## 目标

1. 代码块/行内代码中的 [[...]] 示例不参与断链检测。
2. 正文真实断链仍报告；既有别名/锚点解析不回归。

## 方案

### Task 1（TDD）：剥离代码

- `checkBrokenLinks` 阅读 content 后增加：
```
const withoutCode = content
  .replace(/```[\s\S]*?```/g, '')
  .replace(/~~~[\s\S]*?~~~/g, '')
  .replace(/`[^`\n]*`/g, '');
```
然后 `while ((match = linkRegex.exec(withoutCode)) !== null)`；
- target 解析保持 `split('|')[0].split('#')[0].trim()`。

### 测试

新增 `app/tests/knowledge/wikiLinterBrokenLinksCode.test.ts`（临时 wiki，仅取 broken-links 规则）：

1. b.md 存在；a.md 内容示例：
```
# A
```md
[[missing-fenced]]
```
行内 `[[missing-inline]]` 示例
真实断链 [[real-missing]]
```
（用真实换行/fence 写文件）；
2. run 后 broken-links 仅 1 条且 message 含 real-missing，不含 missing-fenced/missing-inline（旧实现 3 条）；
3. 加 `[[b|别名]]` 后不产生额外断链（既有解析不回归）。

## 验收标准

- 代码块/行内代码不误报断链；真实断链不丢失；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1263`。

## 实施结果（2026-12-27）

- WikiLinter.checkBrokenLinks 扫描前剥离 fenced code（```/~~~）与行内代码（`...`），仅对剥离后的正文匹配 [[target]]；示例链接不再误报，真实断链与别名/锚点解析不回归。
- 新增 `app/tests/knowledge/wikiLinterBrokenLinksCode.test.ts`（1 pass）。
- 关联 issue：#1263（提交 `Fixes #1263` 后关闭）。

