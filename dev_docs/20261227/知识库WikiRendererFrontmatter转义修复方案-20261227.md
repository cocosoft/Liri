# 知识库 WikiRenderer Frontmatter 转义修复方案

- Issue: [#1311](https://github.com/cocosoft/Liri/issues/1311) `[bug] WikiRenderer frontmatter 字符串未 YAML 转义，null/数组等字段被改型或丢失`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/wiki/WikiRenderer.ts`、`app/tests/knowledge/wikiRendererFrontmatterEscaping.test.ts`

## 目标

1. 字符串字段（含 title/id）YAML 安全双引号序列化，保留原字符串。
2. 正常渲染结构与既有字段不回归。

## 方案

### Task 1（TDD）：安全序列化

- `formatFrontmatterValue` 字符串分支统一：
```
if (typeof value === 'string') {
  return `${key}: ${JSON.stringify(value)}`;
}
```
（JSON.stringify 输出双引号字符串，合法 YAML，安全处理换行/引号/反斜杠/特殊标量。）
- render 头部字段：
```
lines.push(this.formatFrontmatterValue('id', input.id));
lines.push(`kind: ${kind}`); // kind 若可能特殊也格式化：this.formatFrontmatterValue('kind', kind)
lines.push(this.formatFrontmatterValue('title', title));
```
采用 `formatFrontmatterValue` 对 id/kind/title 输出；kind 保持字符串。
- 数组分支元素也安全化：`value.map((v) => JSON.stringify(String(v)))`（已有 `"${String(v)}"` 不处理引号/换行；改为 JSON.stringify）。
- 数字/布尔/对象分支不变（对象 JSON.stringify 输出可被 YAML 解析）。

### 测试

新增 `app/tests/knowledge/wikiRendererFrontmatterEscaping.test.ts`：

1. `const rendered = await new WikiRenderer().render({kind:'person', id:'p:1', fields:{title:'[Title]', note:'null', flow:'[1, 2]', multi:'line1\nline2'}});`
2. `const parsed = parseKnowledgeFrontmatter(rendered);` 断言 frontmatter：
   - `id === 'p:1'`（旧实现？id line unquoted p:1 may load as string 'p:1' actually `p:1` YAML maybe string; but title `[Title]` array -> parse 'Title'; note null skipped；flow array -> '1, 2'；multi newline maybe；）
   - `title === '[Title]'`（旧实现 'Title' 或 undefined）；
   - `note === 'null'`（旧实现 undefined）；
   - `flow === '[1, 2]'`（旧实现 '1, 2'）；
   - `multi === 'line1\nline2'`（YAML 双引号保留\n；旧实现可能解析错误/折叠）；
3. 正常字段渲染包含 `# [Title]`、数字/布尔保留；`renderIndex` 仍包含 `## 知识库索引`（不回归）。

## 验收标准

- 特殊字符串 frontmatter 解析后保持原值；正常渲染不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1311`。

## 实施结果（2026-12-27）

- WikiRenderer.render 的 id/kind/title 改为经 formatFrontmatterValue 输出；字符串值统一 JSON.stringify 双引号安全序列化（换行/特殊标量/引号/反斜杠安全）；数组元素同样 JSON.stringify；数字/布尔/对象分支不变；标题/索引渲染结构不回归。
- 新增 `app/tests/knowledge/wikiRendererFrontmatterEscaping.test.ts`（1 pass）。
- 关联 issue：#1311（提交 `Fixes #1311` 后关闭）。

