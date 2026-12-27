# 知识库摘要中文 wordCount 增强方案

- Issue: [#516](https://github.com/cocosoft/Liri/issues/516) `[enhancement] 摘要服务 wordCount 支持中文按字计数`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/KnowledgeDigestService.ts`、`app/tests/knowledge/digestWordCountCjk.test.ts`

## 目标

1. 摘要服务 wordCount 对 CJK 字符按字计数，对拉丁文本按空白分词计数，混排求和。
2. 纯英文统计与现有一致。

## 方案

### Task 1（TDD）：CJK 词数统计

- 新增模块级 helper：
```
const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF]/g;
function countWords(text: string): number {
  const cjkCount = (text.match(CJK_REGEX) ?? []).length;
  const nonCjkCount = text
    .replace(CJK_REGEX, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  return cjkCount + nonCjkCount;
}
```
- `extractDigest` 中 `const wordCount = countWords(body);`。

### 测试

新增 `app/tests/knowledge/digestWordCountCjk.test.ts`（临时 home override + KnowledgeDigestService）：

1. 写 `zh.md` 正文 `'中文内容测试'`，`en.md` 正文 `'hello world'`，`mix.md` 正文 `'中文 hello'`；
2. `buildDigest()` 后断言 wordCount 分别为 6、2、3；
3. 既有摘要测试保持通过。

## 验收标准

- 中文按字、英文按词、混排求和统计正确，英文行为不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #516`。

## 实施结果（2026-12-27）

- `KnowledgeDigestService` 新增 `countWords`（CJK 字符按字 + 去 CJK 后按空白分词），`extractDigest` 使用该统计。
- 新增 `app/tests/knowledge/digestWordCountCjk.test.ts`（1 pass）。
- 关联 issue：#516（提交 `Fixes #516` 后关闭）。

