# 知识库更新无 frontmatter 元数据修复方案

- Issue: [#572](https://github.com/cocosoft/Liri/issues/572) `[bug] handleUpdateKnowledgeDoc 无 frontmatter 兜底分支丢失 category/tags 元数据`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/handlers/knowledge-handlers.ts`、`app/tests/knowledge/updateDocFallbackMeta.test.ts`

## 目标

1. 无 frontmatter 兜底分支按主分支规范写入可选 `category`/`tags`。
2. 未传时保持现有 frontmatter（title/updated_at）。
3. `knowledge-handlers.ts` ≤2000 行（当前 2000）。

## 方案

### Task 1（TDD）：兜底分支写入元数据

- 兜底分支 `newContent` 前构造可选行：
```
const fallbackFm: string[] = [];
if (category !== undefined) {
  fallbackFm.push(`category: ${yamlQuote(category)}`);
}
if (Array.isArray(tags)) {
  fallbackFm.push(`tags: [${tags.map(yamlQuote).join(', ')}]`);
}
```
- `newContent` 数组在 title 行后插入：`...fallbackFm,`。
- 行数控制：新增约 8 行，需在 handler 中合并/删除等量空行（保持 ≤2000）。

### 测试

新增 `app/tests/knowledge/updateDocFallbackMeta.test.ts`（临时 home override；spy ops getDefaultKnowledgeRoot/parseKnowledgeFrontmatter；spy clearKnowledgeDocsCache；mock rebuildKnowledgeDigest）：

1. 创建无 frontmatter 的 `knowledge/root.md`（内容 `# Root\nold`）；
2. body `{docPath:'root.md', content:'# Root\nnew body', category:'C', tags:['a b','c"d']}` 调 handleUpdateKnowledgeDoc；
3. 断言 status 200，读取文件 parseKnowledgeFrontmatter 后 `frontmatter.category==='C'`、tags 解析包含 `a b` 与 `c"d`；
4. 无 category/tags 时仅 title/updated_at。

## 验收标准

- 兜底分支保留分类/标签元数据且不丢转义；handler 行数 ≤2000；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #572`。

## 实施结果（2026-12-27）

- `handleUpdateKnowledgeDoc` 兜底分支新增可选 category/tags frontmatter 行，使用 yamlQuote 转义；`knowledge-handlers.ts` 保持 ≤2000 行。
- 新增 `app/tests/knowledge/updateDocFallbackMeta.test.ts`（1 pass）。
- 关联 issue：#572（提交 `Fixes #572` 后关闭）。

