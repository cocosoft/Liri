# 知识库 Writer 与导出 frontmatter 转义修复方案

- Issue: [#170](https://github.com/cocosoft/Liri/issues/170) `[bug] KnowledgeBaseWriter 与 knowledge_export 的 frontmatter 仍未统一 YAML 转义`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeBaseWriter.ts`、`tools/KnowledgeExportTool.ts`、`app/tests/knowledge/writerAndExportFrontmatterEscape.test.ts`

## 目标

1. `KnowledgeBaseWriter.buildFrontmatter` 字符串字段（title/category/createdAt/source 等）与数组元素统一使用 `yamlQuote`。
2. `KnowledgeExportTool` 导出的 Markdown frontmatter title/category 使用 `yamlQuote`。
3. 保持导出文件/文件写入行为与现有测试兼容。

## 方案

### Task 1（TDD）：Writer / Export 统一 yamlQuote

- `KnowledgeBaseWriter.ts` 从 `./frontmatter` 导入 `yamlQuote`：
  - 字符串分支：`lines.push(`${key}: ${yamlQuote(value)}`)`；
  - 数组分支：`value.map((v) => yamlQuote(v))`。
- `KnowledgeExportTool.ts` 从 `../frontmatter` 导入 `yamlQuote`：
  - `title: ${yamlQuote(doc.title)}`、`category: ${yamlQuote(doc.category)}`。

### 测试

新增 `app/tests/knowledge/writerAndExportFrontmatterEscape.test.ts`：

1. Writer（`setUserDataDirOverride` 临时 home）：`writeEntry({title:'T"x', category:'cat"y\ninjected: true', tags:['a"b','c\\d'], content:'body'})` 后读取 `writer.resolveEntryPath(title)`，用 `parseKnowledgeFrontmatter` 断言 title/category/tags 原值且无 `injected` 字段；
2. Export（mock `knowledgeDocsProvider.buildIndex` 返回特殊字符 title/category 文档，`setUserDataDirOverride` 临时 home + targetDir 在 `exports/knowledge` 下）：执行 `KnowledgeExportTool.execute({format:'markdown', targetDir})`，读取导出文件断言 `parseKnowledgeFrontmatter` 读回原值且无注入字段。

## 验收标准

- Writer 与导出 Markdown 的 frontmatter 对引号/反斜杠/换行安全；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #170`。

## 实施结果（2026-12-27）

- `KnowledgeBaseWriter.buildFrontmatter` 字符串与数组元素统一使用 `yamlQuote`；`KnowledgeExportTool` 导出 Markdown 的 title/category 同样使用 `yamlQuote`。
- 新增 `app/tests/knowledge/writerAndExportFrontmatterEscape.test.ts`（2 pass），覆盖 Writer 与导出 Markdown 含引号/换行/反斜杠元数据的解析。
- 关联 issue：#170（提交 `Fixes #170` 后关闭）。

