# 知识库 Schema 迁移非法 Frontmatter 修复方案

- Issue: [#1674](https://github.com/cocosoft/Liri/issues/1674) `[bug] KnowledgeSchemaMigration 非法 frontmatter YAML 被二次包裹污染文档`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeSchemaMigration.ts`、`app/tests/knowledge/schemaMigrationMalformedFrontmatter.test.ts`

## 目标

1. 非法 YAML frontmatter 迁移返回 error 且不修改文件。
2. 无 frontmatter/合法旧版本/版本已最新迁移不回归。

## 方案

### Task 1（TDD）：区分 malformed

- `parseFrontmatter` 返回增加 `malformed?: boolean`：
  - 无 `---` 包裹：`{frontmatter:null, body:normalized}`（malformed 未设置）；
  - 有包裹但 `load()` 抛错或解析结果非对象：`{frontmatter:null, body:normalized, malformed:true}`；
- `migrateKnowledgeSchema`：`if (!frontmatter && malformed) return { migrated:false, error:'frontmatter YAML 解析失败' }`（不写文件）；无 frontmatter 且非 malformed 仍保留自动添加逻辑。

### 测试

新增 `app/tests/knowledge/schemaMigrationMalformedFrontmatter.test.ts`（临时 dir）：

1. 文件 m.md 内容 `---\ntitle: [unclosed\n---\nbody`：
   - `const r = await migrateKnowledgeSchema(file);` 断言 `r.migrated === false`、`r.error` 非空（旧实现 migrated true）；
   - 读取文件内容仍等于原始内容（旧实现双 frontmatter）；
2. 文件 nofm.md 内容 `# Hello\nbody`：`migrated === true` 且以 `---` 开头（不回归）；
3. 文件 up.md 内容 `---\ntitle: U\nschema_version: 1\n---\nbody`：`migrated === false`（不回归）。

## 验收标准

- malformed frontmatter 不写坏文件并返回错误；正常迁移不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1674`。

## 实施结果（2026-12-27）

- parseFrontmatter 区分无 frontmatter 与非法 YAML（malformed），migrateKnowledgeSchema 遇到 malformed 返回 migrated:false + error 且不写文件；无 frontmatter/已最新版本正常迁移不回归。
- 新增 `app/tests/knowledge/schemaMigrationMalformedFrontmatter.test.ts`（1 pass）。
- 关联 issue：#1674（提交 `Fixes #1674` 后关闭）。
