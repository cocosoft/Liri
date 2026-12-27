# 知识库 WikiLinter 断链别名/锚点解析修复方案

- Issue: [#1241](https://github.com/cocosoft/Liri/issues/1241) `[bug] WikiLinter broken-links 未解析 [[目标|别名]]/[[目标#锚点]] 误报断链`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterLinkAlias.test.ts`

## 目标

1. broken-links 解析目标：去掉 `|别名` 与 `#锚点` 后再比较现有页名，空目标跳过。
2. 真实断链仍报告；其他规则/摘要不变。

## 方案

### Task 1（TDD）：target 解析

- 替换：
```
const target = match[1].trim();
```
为：
```
const target = match[1].split('|')[0].split('#')[0].trim();
if (!target) continue;
```
- 其余 link regex 扫描/消息不变。

### 测试

新增 `app/tests/knowledge/wikiLinterLinkAlias.test.ts`（临时 wiki 目录，仅取 broken-links 规则 `new WikiLinter(defaultRules.filter(r=>r.name==='broken-links'))`）：

1. 写 `index.md`（`# Index\n[[a]]`）、`a.md`（`# A\n[[b|显示名]] [[b#section]]`）、`b.md`（`# B`）；
2. `report = await linter.run(dir)`；`report.results.filter(r=>r.rule==='broken-links')` 为空（旧实现 2 条 error）；
3. 写 `c.md`（`# C\n[[missing]]`），再次 run 后 broken-links 仅 1 条且 message 含 missing。

## 验收标准

- 别名/锚点不再误报；真实断链不丢失；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1241`。

## 实施结果（2026-12-27）

- WikiLinter broken-links 目标解析改为 `match[1].split('|')[0].split('#')[0].trim()` 并跳过空目标；与 KnowledgeLinter 口径一致，`[[目标|别名]]`/`[[目标#锚点]]` 不再误报，真实断链仍报告。
- 新增 `app/tests/knowledge/wikiLinterLinkAlias.test.ts`（1 pass）。
- 关联 issue：#1241（提交 `Fixes #1241` 后关闭）。

