# 知识库 JSON 导出 relativePath 增强方案

- Issue: [#463](https://github.com/cocosoft/Liri/issues/463) `[enhancement] knowledge_export JSON 导出补充 relativePath 字段`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/tools/KnowledgeExportTool.ts`、`app/tests/knowledge/exportJsonRelativePath.test.ts`

## 目标

1. `knowledge_export` 的 JSON 导出每条记录包含 `relativePath`。
2. Markdown 导出与既有字段不变。

## 方案

### Task 1（TDD）：补充字段

- `KnowledgeExportTool.execute` 的 JSON 分支：
```
const exportData = docs.map((d) => ({
  relativePath: d.relativePath,
  title: d.title,
  content: d.content,
  category: d.category,
  tags: d.tags ?? [],
  source:
    parseKnowledgeFrontmatter(d.content).frontmatter.source ?? 'manual',
}));
```

### 测试

新增 `app/tests/knowledge/exportJsonRelativePath.test.ts`（临时 home + mock `knowledgeDocsProvider.buildIndex` 返回 `default/a.md` 文档）：

1. 执行 `new KnowledgeExportTool().execute({ format:'json', targetDir }, {} as never)`；
2. 断言 SUCCESS；
3. 读取 `knowledge-export.json`，断言 `arr[0].relativePath === 'default/a.md'` 且 title/content/tags 保持。

## 验收标准

- JSON 导出包含 relativePath，其余导出行为不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #463`。

## 实施结果（2026-12-27）

- `KnowledgeExportTool` JSON 导出记录增加 `relativePath: d.relativePath`，其余字段/导出格式不变。
- 新增 `app/tests/knowledge/exportJsonRelativePath.test.ts`（1 pass）。
- 关联 issue：#463（提交 `Fixes #463` 后关闭）。

