# 知识库 IndexManager 过滤 raw 源文件修复方案

- Issue: [#117](https://github.com/cocosoft/Liri/issues/117) `[bug] 知识库 IndexManager 把 raw/ 源文件当 wiki 页面纳入索引与 AutoRAG`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/IndexManager.ts`、`app/tests/knowledge/indexManagerRawFilter.test.ts`

## 目标

1. `IndexManager.walkDir` 跳过任意层级名为 `raw` 的目录（大小写不敏感），与 `KnowledgeDigestService.collectDocFiles` 口径一致。
2. `listPages()`、`updateIndexMd()`、`AutoRagService.searchPages()` 不再包含 raw 源文件。
3. 不改变 `.` 开头目录、index.md/log.md 的既有排除规则。

## 方案

### Task 1（TDD）：walkDir 跳过 raw 目录

- `KnowledgeIndexManager.walkDir`：`if (entry.name.startsWith('.')) continue;` 后增加 `if (entry.name.toLowerCase() === 'raw') continue;`（目录与文件均跳过；跳过目录递归即可）。
- 补测试 `app/tests/knowledge/indexManagerRawFilter.test.ts`：
  - 临时 `LIRI_HOME` 下创建 `wiki/page.md`、`raw/source.md`、`domains/finance/raw/raw-fin.md`、`domains/finance/wiki/fin.md`；
  - `listPages()` 包含 `wiki/page.md` 与 `domains/finance/wiki/fin.md`，不包含任意 `raw/` 下 `.md`；
  - `updateIndexMd()` 生成的 `index.md` 不含 `source.md` / `raw-fin.md`；
  - `AutoRagService.searchPages(['rawOnlyKeyword'])` 不命中 raw 文件。

## 验收标准

- raw 及 domains/*/raw 下 `.md` 不进入 wiki 页面索引/AutoRAG；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #117`。

## 实施结果（2026-12-27）

- `IndexManager.walkDir` 跳过大小写不敏感的 `raw` 目录，`listPages` / `updateIndexMd` / `AutoRagService` 均不再包含 raw 源文件。
- 新增 `app/tests/knowledge/indexManagerRawFilter.test.ts`（3 pass），覆盖列表、index.md 生成与 AutoRAG L2 检索。
- 关联 issue：#117（提交 `Fixes #117` 后关闭）。

