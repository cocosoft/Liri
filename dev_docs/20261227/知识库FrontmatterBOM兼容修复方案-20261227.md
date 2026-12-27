# 知识库 Frontmatter BOM 兼容修复方案

- Issue: [#1504](https://github.com/cocosoft/Liri/issues/1504) `[bug] 知识库 frontmatter 解析不兼容 UTF-8 BOM，合法文档被误报/元数据丢失/重复包裹`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/frontmatter.ts`、`packages/knowledge/src/knowledge/lint/WikiLinter.ts`、`packages/knowledge/src/knowledge/lint/wikiSchemaRule.ts`、`packages/knowledge/src/knowledge/KnowledgeSchemaMigration.ts`、`app/tests/knowledge/frontmatterBomCompatibility.test.ts`

## 目标

1. 带 UTF-8 BOM 的合法 frontmatter 正常解析/校验/迁移。
2. 无 BOM 行为不回归。

## 方案

### Task 1（TDD）：统一剥离 BOM

- `frontmatter.ts` `parseKnowledgeFrontmatter`：
```
const contentNoBom = content.replace(/^\uFEFF/, '');
const normalized = contentNoBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
```
（后续 match/body 基于 normalized。）
- `WikiLinter.ts`：
  - `checkMissingFrontmatter`：`const content = readFileSync(...).replace(/^\uFEFF/, '')`；
  - `checkBrokenLinks` 可同样 strip（源文件 BOM 不影响链接；可选）。
- `wikiSchemaRule.ts`：读取 content 后 `const content = readFileSync(...).replace(/^\uFEFF/, '')`。
- `KnowledgeSchemaMigration.ts` `parseFrontmatter`：
```
const normalized = content.replace(/^\uFEFF/, '');
const match = normalized.match(/^---\r?\n.../);
...
return { frontmatter: parsed..., body: match[2] ?? '' };
```
无 frontmatter 返回 `{frontmatter:null, body: normalized}`。

### 测试

新增 `app/tests/knowledge/frontmatterBomCompatibility.test.ts`（临时 HOME/wiki 目录）：

1. BOM 文件 `a.md` 内容 `\uFEFF---\ntitle: A\ntags: [t1]\n---\n\nbody`：
   - `parseKnowledgeFrontmatter(content).frontmatter.title === 'A'`、tags `'t1'`（旧 undefined）；
2. 仅 missing-frontmatter rule 的 WikiLinter run：结果为空（旧 1 条缺少 frontmatter）；
3. 临时 wiki + `.schema/entities.yaml` kind person 必填 name，BOM 页面 `\uFEFF---\nkind: person\nname: Alice\n---\nbody`：schema-mismatch 结果为空（旧误报/解析失败）；
4. `migrateKnowledgeSchema` 对 BOM + `schema_version: 1` 文件返回 `migrated: false`，且内容中 `---` frontmatter 块未重复（旧 migrated true 包裹旧 frontmatter）。

## 验收标准

- BOM 文档解析/lint/schema/迁移正常；无 BOM 不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1504`。

## 实施结果（2026-12-27）

- parseKnowledgeFrontmatter、WikiLinter missing-frontmatter、wikiSchemaRule、KnowledgeSchemaMigration.parseFrontmatter 统一剥离开头 UTF-8 BOM；BOM 合法文档元数据/校验/schema/迁移正常，不再误报或重复包裹 frontmatter，无 BOM 不回归。
- 新增 `app/tests/knowledge/frontmatterBomCompatibility.test.ts`（1 pass）。
- 关联 issue：#1504（提交 `Fixes #1504` 后关闭）。

