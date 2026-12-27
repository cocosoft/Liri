# 知识库 vectorStore 配置校验修复方案

- Issue: [#482](https://github.com/cocosoft/Liri/issues/482) `[bug] KnowledgeConfig vectorStore 配置未校验，非法 type/topK/minScore 被保留`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeConfig.ts`、`app/tests/knowledge/configVectorStoreValidation.test.ts`

## 目标

1. `sanitizeData` 校验 vectorStore 的 type/topK/minScore；非法值回退合法默认/fallback。
2. 非对象 vectorStore 忽略；合法配置保留。

## 方案

### Task 1（TDD）：vectorStore 归一化

- `sanitizeData` 末尾替换：
```
if (data.vectorStore && typeof data.vectorStore === 'object' && !Array.isArray(data.vectorStore)) {
  const vs = data.vectorStore;
  const fb = fallback.vectorStore ?? { type: 'jsonl', topK: 5, minScore: 0.3 };
  result.vectorStore = {
    type:
      vs.type === 'jsonl' || vs.type === 'sqlite_vec'
        ? vs.type
        : fb.type,
    topK: validNumber(vs.topK, fb.topK, { min: 1, integer: true }),
    minScore: validNumber(vs.minScore, fb.minScore, { min: 0, max: 1 }),
  };
}
```
- 注意 `data.vectorStore` 类型为可选对象，运行时仍可能收到非法字符串；用类型守卫读取。
- 空对象/缺字段回退默认值；合法字段保留。

### 测试

新增 `app/tests/knowledge/configVectorStoreValidation.test.ts`（临时 home override）：

1. 写 `home/config/knowledge.json` 含 `vectorStore:{type:'bad',topK:-5,minScore:5}`，`await KnowledgeConfig.load()` 断言 `vectorStore` 为 `{type:'jsonl',topK:5,minScore:0.3}`；
2. `cfg.update({ vectorStore:{ type:'sqlite_vec', topK:10, minScore:0.6 } })` 保留合法值；
3. `cfg.update({ vectorStore:{ type:'bad', topK:0, minScore:-1 } as never })` 被纠正为上一合法/默认值；
4. `cfg.update({ vectorStore:'bad' as never })` 忽略，不产生非法 vectorStore。

## 验收标准

- vectorStore 非法字段被纠正/忽略，合法配置保留；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #482`。

## 实施结果（2026-12-27）

- `KnowledgeConfig.sanitizeData` 对 vectorStore 校验 type/topK/minScore（默认 jsonl/5/0.3，非法回退 fallback），非对象忽略。
- 新增 `app/tests/knowledge/configVectorStoreValidation.test.ts`（1 pass）。
- 关联 issue：#482（提交 `Fixes #482` 后关闭）。

