# 知识库 WikiLinter 嵌套路径链接修复方案

- Issue: [#1430](https://github.com/cocosoft/Liri/issues/1430) `[bug] WikiLinter 嵌套路径页面 [[sub/a]] 被误报断链与孤儿页`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterNestedPaths.test.ts`

## 目标

1. 嵌套页面相对路径引用（去 .md）被 broken-links/orphan-files 识别。
2. basename 引用与真实断链/孤儿行为不回归。

## 方案

### Task 1（TDD）：双形式匹配

- `checkBrokenLinks`：
```
const existingPages = new Set<string>();
for (const f of files) {
  existingPages.add(basename(f, '.md'));
  existingPages.add(f.replace(/\\/g, '/').replace(/\.md$/, ''));
}
```
- `checkOrphanFiles`：
```
const relNoExt = file.replace(/\\/g, '/').replace(/\.md$/, '');
const candidates = [...new Set([pageName, relNoExt])];
const alt = candidates.map(escapeRegex).join('|');
const linkPattern = new RegExp(
  `\\[\\[\\s*(?:${alt})\\s*(?:[|#][^\\]]*)?\\]\\]`
);
```
- 不改变 code block 剥离、alias/anchor 等既有逻辑。

### 测试

新增 `app/tests/knowledge/wikiLinterNestedPaths.test.ts`（临时 wiki）：

1. index.md 内容 `# Index\n[[sub/a|别名]]`；sub/a.md；b.md 内容 `# B\n[[sub/a]]`；orphan.md 未引用；
2. broken-links 规则结果为空（旧报 sub/a 断链）；
3. orphan-files 仅 orphan.md，不含 sub/a.md（旧报 sub/a.md）；
4. b.md 追加 `[[missing]]` 后 broken-links 报 1 条 missing（不回归）。

## 验收标准

- 嵌套路径引用不误报；真实断链/孤儿不丢失；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1430`。

## 实施结果（2026-12-27）

- WikiLinter.checkBrokenLinks existingPages 同时收录 basename 与相对路径（去 .md）；checkOrphanFiles 对 basename/相对路径任一形式匹配 index 引用；嵌套页 `[[sub/a]]` 不再误报断链/孤儿，真实缺失仍报错。
- 新增 `app/tests/knowledge/wikiLinterNestedPaths.test.ts`（1 pass）。
- 关联 issue：#1430（提交 `Fixes #1430` 后关闭）。

