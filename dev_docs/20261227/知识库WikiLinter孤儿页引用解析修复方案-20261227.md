# 知识库 WikiLinter 孤儿页引用解析修复方案

- Issue: [#1262](https://github.com/cocosoft/Liri/issues/1262) `[bug] WikiLinter orphan-files 未识别 [[页面|别名]]/[[页面#锚点]] 引用误报孤儿页`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterOrphanAlias.test.ts`

## 目标

1. index 中 `[[页面|别名]]`/`[[页面#锚点]]` 引用能识别对应页面，不误报孤儿。
2. 真正未引用页面仍报告 orphan-files。

## 方案

### Task 1（TDD）：引用正则

- `checkOrphanFiles` 中：
```
const linkPattern = new RegExp(
  `\\[\\[\\s*${escapeRegex(pageName)}\\s*(?:[|#][^\\]]*)?\\]\\]`
);
```
（允许目标两侧空白、可选 `|别名` 与 `#锚点`；`escapeRegex(pageName)` 保留）。
- 其余逻辑不变。

### 测试

新增 `app/tests/knowledge/wikiLinterOrphanAlias.test.ts`（临时 wiki，仅取 orphan-files 规则）：

1. index.md 内容 `# Index\n[[a|别名]] [[a#section]]`；
2. a.md、b.md 存在；run 后 orphan-files 结果仅 b.md（旧实现 a+b 两条）；
3. 修正 index 引用 `[[b]]` 后 run 结果为空。

## 验收标准

- 别名/锚点引用不再误报孤儿页；真实孤儿仍报告；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1262`。

## 实施结果（2026-12-27）

- WikiLinter.checkOrphanFiles 的 index 链接正则改为允许目标两侧空白、可选 `|别名` 与 `#锚点`；被引用页面不再误报 orphan-files，真实未引用页面仍报告。
- 新增 `app/tests/knowledge/wikiLinterOrphanAlias.test.ts`（1 pass）。
- 关联 issue：#1262（提交 `Fixes #1262` 后关闭）。

