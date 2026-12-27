# 知识库 WikiLinter Schema 损坏实体容错修复方案

- Issue: [#1291](https://github.com/cocosoft/Liri/issues/1291) `[bug] WikiLinter schema-mismatch 损坏实体项导致规则抛错整体漏检`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/lint/wikiSchemaRule.ts`、`app/tests/knowledge/wikiSchemaCorruptEntities.test.ts`

## 目标

1. entities.yaml 含 null/非对象/缺 kind 项时跳过该项，不使规则抛错。
2. 其余合法实体字段校验正常产出结果。

## 方案

### Task 1（TDD）：过滤合法实体

- 解析后：
```
const rawEntities: unknown[] = Array.isArray(parsed?.entities)
  ? parsed.entities
  : [];
schemaEntities = [];
for (const item of rawEntities) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
  const entity = item as { kind?: unknown; fields?: unknown; displayName?: unknown };
  if (typeof entity.kind !== 'string' || !entity.kind.trim()) continue;
  const fields =
    entity.fields && typeof entity.fields === 'object' && !Array.isArray(entity.fields)
      ? (entity.fields as Record<string, FieldDef>)
      : {};
  schemaEntities.push({
    kind: entity.kind.trim(),
    fields,
    displayName:
      typeof entity.displayName === 'string' && entity.displayName.trim()
        ? entity.displayName
        : entity.kind.trim(),
  });
}
```
- 后续 schemaMap 循环安全。

### 测试

新增 `app/tests/knowledge/wikiSchemaCorruptEntities.test.ts`（临时 wiki + `.schema/entities.yaml` 内容含 `- null`、`- kind: 123`（或标量）和合法 person 定义 required name；只取 schema-mismatch 规则）：

1. 写 good.md kind person name Alice → 无 schema-mismatch 结果；
2. 写 missing.md kind person 无 name → 结果含缺少 name 1 条（旧实现因 null 项抛错导致规则整体跳过，结果 0）；
3. 写 unknown.md kind unknown → 结果含未定义 1 条。

## 验收标准

- 损坏实体项被跳过不影响合法 schema 校验；正常 schema 报错不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1291`。

## 实施结果（2026-12-27）

- `wikiSchemaRule.ts` 在 entities.yaml 解析后过滤合法实体（仅对象且 kind 非空字符串；fields 仅对象；displayName 回退 kind），null/标量等坏项被跳过，不再使 schema-mismatch 规则抛错整体漏检；合法实体缺字段/未知 kind 仍报告。
- 新增 `app/tests/knowledge/wikiSchemaCorruptEntities.test.ts`（1 pass）。
- 关联 issue：#1291（提交 `Fixes #1291` 后关闭）。

