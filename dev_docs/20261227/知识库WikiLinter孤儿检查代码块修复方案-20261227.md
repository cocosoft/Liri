# 知识库 WikiLinter 孤儿检查代码块修复方案

- Issue: [#1583](https://github.com/cocosoft/Liri/issues/1583) `[bug] WikiLinter.checkOrphanFiles 未剥离代码块，index 代码示例链接遮蔽孤儿页`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`app/tests/knowledge/wikiLinterOrphanCodeBlocks.test.ts`

## 目标

1. checkOrphanFiles 匹配 index 引用前剥离 fenced code 与行内代码，代码示例中的 [[页面]] 不再算引用。
2. 正常引用/别名/锚点/嵌套路径不回归。

## 方案

### Task 1（TDD）：剥离代码

- `checkOrphanFiles`：
```
const rawIndexContent = readFileSync(indexFile, 'utf-8');
const indexContent = rawIndexContent
  .replace(/```[\s\S]*?```/g, '')
  .replace(/~~~[\s\S]*?~~~/g, '')
  .replace(/`[^`\n]*`/g, '');
```
（与 checkBrokenLinks 同逻辑；后续 linkPattern 使用剥离后的内容。）

### 测试

新增 `app/tests/knowledge/wikiLinterOrphanCodeBlocks.test.ts`（临时 wiki 目录）：

- index.md 内容：
```
# Index
```md
[[b]]
```
`[[c]]`
[[d]]
```
（实际使用 fenced ``` 与行内）
- b.md/c.md/d.md 内容带 frontmatter；
- 仅 orphan-files rule 跑 `new WikiLinter([rule]).run(wikiDir)`：
  - results 中 orphan 的 file 包含 b.md、c.md，不包含 d.md（旧实现三者都不报）；
  - 可断言按文件名集合 `['b.md','c.md']`。

## 验收标准

- 代码块示例不再遮蔽孤儿页；正常引用不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1583`。

## 实施结果（2026-12-27）

- WikiLinter.checkOrphanFiles 匹配 index 引用前剥离 fenced code 块与行内代码，代码示例中的链接不再遮蔽孤儿页；正常引用不回归。
- 新增 `app/tests/knowledge/wikiLinterOrphanCodeBlocks.test.ts`（1 pass）。
- 关联 issue：#1583（提交 `Fixes #1583` 后关闭）；原方案提出的 cleanupOrphans 空集合 SQL 问题经实测 SQLite 未报错，已按非缺陷替换本项。

