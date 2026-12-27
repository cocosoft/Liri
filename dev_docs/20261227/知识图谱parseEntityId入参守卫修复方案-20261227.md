# 知识图谱 parseEntityId 入参守卫修复方案

- Issue: [#1690](https://github.com/cocosoft/Liri/issues/1690) `[bug] KnowledgeGraph.parseEntityId 非字符串入参抛 TypeError`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/graph/entityId.ts`、`app/tests/knowledge/graphParseEntityIdGuard.test.ts`

## 目标

1. parseEntityId 非字符串返回 null。
2. 合法 ID 解析不回归。

## 方案

### Task 1（TDD）：类型守卫

- `parseEntityId(entityId)` 开头：`if (typeof entityId !== 'string') return null;`

### 测试

新增 `app/tests/knowledge/graphParseEntityIdGuard.test.ts`：

1. `expect(KnowledgeGraph.parseEntityId(null as never)).toBeNull()`（旧 TypeError）；
2. `expect(KnowledgeGraph.parseEntityId(123 as never)).toBeNull()`；
3. `expect(KnowledgeGraph.parseEntityId('botany:species:venus_flytrap')).toEqual({domain:'botany',kind:'species',slug:'venus_flytrap'})`（不回归）。

## 验收标准

- 非字符串返回 null；合法解析不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1690`。

## 实施结果（2026-12-27）

- parseEntityId 对非字符串入参返回 null，不再调用 split 抛 TypeError；合法三段 ID 解析不回归。
- 新增 `app/tests/knowledge/graphParseEntityIdGuard.test.ts`（1 pass）。
- 关联 issue：#1690（提交 `Fixes #1690` 后关闭）。
