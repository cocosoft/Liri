# 知识库 Registry GetBase 名称规范化修复方案

- Issue: [#1431](https://github.com/cocosoft/Liri/issues/1431) `[bug] KnowledgeBaseRegistry.getBase 未 trim 名称与其它方法口径不一致`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeBaseRegistry.ts`、`app/tests/knowledge/registryGetBaseTrim.test.ts`

## 目标

1. getBase 对名称 trim/校验后匹配；非法返回 null 不抛错。
2. 正常 getBase/创建/缺失语义不回归。

## 方案

### Task 1（TDD）：安全名称匹配

- `getBase`：
```
async getBase(name: string): Promise<KnowledgeBase | null> {
  let safeName: string;
  try {
    safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
  } catch {
    return null;
  }
  const all = await this.listBases();
  return all.find((b) => b.name === safeName) || null;
}
```

### 测试

新增 `app/tests/knowledge/registryGetBaseTrim.test.ts`（临时 root + setKnowledgeRoot）：

1. `await registry.createBase(' notes ','Notes')`；
2. `(await registry.getBase(' notes '))?.name === 'notes'`（旧 null）；
3. `(await registry.getBase('notes'))?.name === 'notes'`；
4. `await registry.getBase('../escape')` 为 null；`await registry.getBase('missing')` 为 null（不回归）。

## 验收标准

- 名称空白/合法规范化命中；非法/缺失返回 null；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1431`。
