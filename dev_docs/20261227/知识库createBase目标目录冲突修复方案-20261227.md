# 知识库 createBase 目标目录冲突修复方案

- Issue: [#296](https://github.com/cocosoft/Liri/issues/296) `[bug] createBase 未检查目标目录存在，会登记孤儿目录`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeBaseRegistry.ts`、`app/tests/knowledge/baseCreateDirConflict.test.ts`

## 目标

1. `createBase` 在创建/登记前检查目标目录是否已存在，存在则抛错且不改注册表/目录。
2. 目标目录不存在时行为不变。

## 方案

### Task 1（TDD）：existsSync 检查

- `createBase` 在注册表检查后计算 `baseDir`；若 `existsSync(baseDir)` 抛错：
```
const baseDir = join(this.knowledgeRoot, safeName);
if (existsSync(baseDir)) {
  throw new Error(`知识库目录 "${baseDir}" 已存在`);
}
await mkdir(baseDir, { recursive: true });
```
- 其余逻辑不变。

### 测试

新增 `app/tests/knowledge/baseCreateDirConflict.test.ts`（临时 root + `new KnowledgeBaseRegistry()`）：

1. `await registry.createBase('src','源')`；创建孤儿目录 `root/orphan` 与 `root/orphan/keep.md` 内容 `KEEP`；
2. `await expect(registry.createBase('orphan','孤儿')).rejects.toThrow()`；
3. 读取 `root/.pyapp-knowledge.json` 断言 `bases.orphan` 不存在，`keep.md` 内容保持 `KEEP`。

## 验收标准

- 孤儿目录不被登记/修改；正常创建行为保持；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #296`。

## 实施结果（2026-12-27）

- `KnowledgeBaseRegistry.createBase` 在 `mkdir`/登记前检查 `existsSync(baseDir)`，存在则抛错且不修改注册表/目录。
- 新增 `app/tests/knowledge/baseCreateDirConflict.test.ts`（1 pass）。
- 关联 issue：#296（提交 `Fixes #296` 后关闭）。

