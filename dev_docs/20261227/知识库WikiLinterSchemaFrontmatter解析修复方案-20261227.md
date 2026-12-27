# 知识库 WikiLinter Schema Frontmatter 解析修复方案

- Issue: [#1281](https://github.com/cocosoft/Liri/issues/1281) `[bug] WikiLinter schema-mismatch frontmatter 闭合分隔符误匹配字段值导致误报`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/wikiSchemaRule.ts`、`app/tests/knowledge/wikiSchemaFrontmatterParse.test.ts`

## 目标

1. schema-mismatch 按行严格解析 frontmatter，字段值中的 `---` 不截断闭合边界。
2. 正常schema字段校验/缺字段/未知kind不回归。

## 方案

### Task 1（TDD）：按行解析

- `checkSchemaFieldMatch` 中替换：
```
const trimmed = content.trim();
if (!trimmed.startsWith('---')) continue;

const fmEnd = trimmed.indexOf('---', 3);
if (fmEnd === -1) continue;

const fmLines = trimmed.slice(3, fmEnd).split('\n').filter(Boolean);
```
为：
```
const trimmed = content.trim();
const lines = trimmed.split(/\r?\n/);
if (lines[0]?.trim() !== '---') continue;
const endIdx = lines.findIndex(
  (line, idx) => idx > 0 && line.trim() === '---'
);
if (endIdx === -1) continue;
const fmLines = lines.slice(1, endIdx).filter(Boolean);
```
- 后续字段解析逻辑不变（支持 `key: value` 去引号）。

### 测试

新增 `app/tests/knowledge/wikiSchemaFrontmatterParse.test.ts`（临时 wiki + 写 `.schema/entities.yaml` 定义 entities: kind person displayName 人物 fields name required:true；用 `new WikiLinter([defaultRules.find(r=>r.name==='schema-mismatch')!])`）：

1. good.md frontmatter `kind: person\ndescription: a---b\nname: Alice` → run 结果 0（旧实现因提前截断报缺少必填 name）；
2. missing.md `kind: person\ndescription: x`（无 name）→ 报缺少 name 1 条；
3. unknown.md `kind: unknown` → 报未定义 1 条；
4. 再写 `---foo` 开头 + kind 的页面 → 不按 schema 解析报错（或者被跳过，不回归）。

## 验收标准

- 字段值含 `---` 不再误截断；合法/缺字段/未知 kind 行为不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1281`。

## 实施结果（2026-12-27）

- `wikiSchemaRule.ts` 的 schema-mismatch 改为按行严格解析 frontmatter：首行 trim === '---'，后续找到独立 '---' 闭合行，字段值内 `---` 不再截断；缺必填字段与未知 kind 仍报错。
- 新增 `app/tests/knowledge/wikiSchemaFrontmatterParse.test.ts`（1 pass）。
- 关联 issue：#1281（提交 `Fixes #1281` 后关闭）。

