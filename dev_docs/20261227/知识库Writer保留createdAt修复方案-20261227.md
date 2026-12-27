# 知识库 Writer 保留 createdAt 修复方案

- Issue: [#317](https://github.com/cocosoft/Liri/issues/317) `[bug] KnowledgeBaseWriter 更新文档时重置 createdAt 元数据`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeBaseWriter.ts`、`app/tests/knowledge/writerPreserveCreatedAt.test.ts`

## 目标

1. 更新已有文档时保留原 frontmatter `createdAt`，`updatedAt` 更新为当前时间。
2. 新建文档行为不变。

## 方案

### Task 1（TDD）：读取既有 createdAt

- 在 `writeEntry` 中，先判断 `exists = existsSync(filePath)`，读取既有内容（若存在）并解析 frontmatter：
```
const nowIso = new Date().toISOString();
let existing: string | null = null;
let createdAt = nowIso;
if (exists) {
  existing = await readFile(filePath, 'utf-8');
  const parsedCreatedAt = parseKnowledgeFrontmatter(existing).frontmatter.createdAt;
  if (parsedCreatedAt) createdAt = parsedCreatedAt;
}
```
- 用 `createdAt` 参与 `buildFrontmatter`；后续复用已读的 `existing` 进行 strip/comparison/snapshot（避免二次读盘）。
- 导入 `parseKnowledgeFrontmatter`（从 `./frontmatter`）。

### 测试

新增 `app/tests/knowledge/writerPreserveCreatedAt.test.ts`（临时 `setUserDataDirOverride` home，`new KnowledgeBaseWriter()`）：

1. 写 `writer.resolveEntryPath('Doc')` 文件，frontmatter 含 `createdAt: "2026-01-01T00:00:00.000Z"`、`updatedAt: "2026-01-01T00:00:00.000Z"` 与旧正文；
2. 调 `writer.writeEntry({title:'Doc', content:'new body', category:'知识库', tags:[], source:'manual'})`；
3. 断言 `action==='updated'`，读取解析 frontmatter `createdAt==='2026-01-01T00:00:00.000Z'`，`updatedAt !== '2026-01-01T00:00:00.000Z'`，正文含 `new body`。

## 验收标准

- 更新保留 createdAt、刷新 updatedAt；新建文档 createdAt 正常；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #317`。

## 实施结果（2026-12-27）

- `KnowledgeBaseWriter.writeEntry` 读取既有 frontmatter 的 createdAt（存在时保留），更新时复用既有内容，`updatedAt` 刷新为当前时间。
- 新增 `app/tests/knowledge/writerPreserveCreatedAt.test.ts`（1 pass）。
- 关联 issue：#317（提交 `Fixes #317` 后关闭）。

