# 知识库 Markdown 导出 relativePath 增强方案

- Issue: [#538](https://github.com/cocosoft/Liri/issues/538) `[enhancement] knowledge_export Markdown 导出 frontmatter 补充 relativePath`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/tools/KnowledgeExportTool.ts`、`app/tests/knowledge/exportMarkdownRelativePath.test.ts`

## 目标

1. Markdown 导出 frontmatter 在文档存在 `relativePath` 时写入 `relativePath`。
2. JSON 导出、其余 Markdown 字段与逻辑不变。

## 方案

### Task 1（TDD）：frontmatter 写入 relativePath

- Markdown 导出分支 frontmatter 数组增加：
```
...(doc.relativePath ? [`relativePath: ${yamlQuote(doc.relativePath)}`] : []),
```
- 放在 tags 行之后、frontmatter 结束前即可。

### 测试

新增 `app/tests/knowledge/exportMarkdownRelativePath.test.ts`（临时 home + mock knowledgeDocsProvider.buildIndex 返回 `default/a.md` 文档）：

1. 执行 `execute({format:'markdown', targetDir})`；
2. 读取导出 `A.md`，`parseKnowledgeFrontmatter(content).frontmatter` 断言 `relativePath === 'default/a.md'`、`title === 'A'`、`source === 'manual'`。

## 验收标准

- Markdown frontmatter 包含 relativePath，其他字段不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #538`。

## 实施结果（2026-12-27）

- `KnowledgeExportTool` Markdown 导出 frontmatter 在存在 relativePath 时写入 `relativePath` 字段，其余字段/格式不变。
- 新增 `app/tests/knowledge/exportMarkdownRelativePath.test.ts`（1 pass）。
- 关联 issue：#538（提交 `Fixes #538` 后关闭）。

