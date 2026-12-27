# 知识库 Registry 加载非法 Base 名过滤修复方案

- Issue: [#1511](https://github.com/cocosoft/Liri/issues/1511) `[bug] KnowledgeBaseRegistry.load 未过滤损坏注册表中的非法 base 名称`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeBaseRegistry.ts`、`app/tests/knowledge/registryCorruptBaseNames.test.ts`

## 目标

1. 损坏注册表中的非法 base key 被忽略，不进入 data.bases/listBases。
2. 合法 base 条目加载/list/getBase 不回归。

## 方案

### Task 1（TDD）：key 安全校验

- `load` 的 bases 循环：
```
for (const [name, value] of Object.entries(candidate.bases as Record<string, unknown>)) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
  let safeName: string;
  try {
    safeName = assertSafeKnowledgeBaseName(this.knowledgeRoot, name);
  } catch {
    logger.warning('忽略非法知识库注册条目', { name });
    continue;
  }
  const meta = value as Partial<KnowledgeBaseMeta>;
  bases[safeName] = { ...same as before };
}
```
（合法 key 与原 name 已在正常情况下 sanitize；trim 后 key 用 safeName。若两个 key trim 后相同后者覆盖，可接受。）

### 测试

新增 `app/tests/knowledge/registryCorruptBaseNames.test.ts`（临时 root）：

1. 写 `root/.pyapp-knowledge.json` 内容 `{version:1,bases:{'../escape':{label:'E',enabled:true,icon:'📁',createdAt:1,source:'user'},'CON':{...},'a/b':{...},'notes':{label:'Notes',enabled:true,icon:'📁',createdAt:1,source:'user'}}}`；
2. `registry.setKnowledgeRoot(root); const bases = await registry.listBases();`
3. 断言 `bases.map(b=>b.name)` 等于 `['notes']`（旧实现返回 4 个含 '../escape','CON','a/b'）；
4. `(await registry.getBase('notes'))?.label === 'Notes'`；`await registry.getBase('../escape') === null`（不回归）。

## 验收标准

- 非法 key 被忽略不影响合法条目；正常注册表加载不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1511`。

## 实施结果（2026-12-27）

- KnowledgeBaseRegistry.load 对每个 base key 经 assertSafeKnowledgeBaseName 校验，非法 key（../escape、CON、a/b 等）记录 warning 跳过；合法条目按安全名加载/查询，正常注册表不回归。
- 新增 `app/tests/knowledge/registryCorruptBaseNames.test.ts`（1 pass）。
- 关联 issue：#1511（提交 `Fixes #1511` 后关闭）。

