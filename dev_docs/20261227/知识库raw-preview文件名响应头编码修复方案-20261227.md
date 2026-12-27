# 知识库 raw-preview 文件名响应头编码修复方案

- Issue: [#295](https://github.com/cocosoft/Liri/issues/295) `[bug] raw-preview 中文/特殊字符 PDF 文件名触发 header 非法字符返回 500`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/handlers/knowledge-handlers.ts`、`app/tests/knowledge/rawPreviewFilenameHeader.test.ts`

## 目标

1. `handleKnowledgeRawPreview` 的 `Content-Disposition` 支持 UTF-8 文件名，不再因中文/特殊字符触发 `ERR_INVALID_CHAR`。
2. 保持内联 PDF 预览响应内容与状态。

## 方案

### Task 1（TDD）：RFC 5987 文件名编码

- 将：
```
'Content-Disposition': `inline; filename="${basename(file)}"`,
```
改为：
```
'Content-Disposition': `inline; filename="preview.pdf"; filename*=UTF-8''${encodeURIComponent(basename(file))}`,
```
- 保留 `Content-Type: application/pdf` 等其它头。
- 保持 `knowledge-handlers.ts` ≤ 2000 行（当前 2000，需注意格式化/行数）。

### 测试

新增 `app/tests/knowledge/rawPreviewFilenameHeader.test.ts`（spy CoreAPI ops `getDefaultKnowledgeRoot` 指向临时 home/knowledge；创建 `knowledge/raw/报告.pdf` 内容 Buffer `%PDF-1.4 test`）：

1. 构造 GET `/v1/knowledge/raw-preview?file=${encodeURIComponent('raw/报告.pdf')}`；
2. 调 `handleKnowledgeRawPreview` → 200；
3. 断言 `Content-Type === 'application/pdf'`，`Content-Disposition` 含 `filename*=UTF-8''${encodeURIComponent('报告.pdf')}`，响应体为原始 Buffer。

## 验收标准

- 中文文件名 PDF 返回 200 且 header 合法；内容不变；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #295`。

## 实施结果（2026-12-27）

- `handleKnowledgeRawPreview` 的 `Content-Disposition` 改为 `inline; filename="preview.pdf"; filename*=UTF-8''${encodeURIComponent(basename(file))}`；`knowledge-handlers.ts` 保持 2000 行。
- 新增 `app/tests/knowledge/rawPreviewFilenameHeader.test.ts`（1 pass）。
- 关联 issue：#295（提交 `Fixes #295` 后关闭）。

