# 知识库 WikiRenderer 输入容错修复方案

- Issue: [#1471](https://github.com/cocosoft/Liri/issues/1471) `[bug] WikiRenderer render/renderIndex 非对象输入或缺失字段抛 TypeError`
- 日期：2026-12-27
- 关联文件：`packages/knowledge/src/knowledge/wiki/WikiRenderer.ts`、`app/tests/knowledge/wikiRendererInputGuard.test.ts`

## 目标

1. render/renderIndex 对 null/缺字段/非数组边等安全输出不抛错。
2. 正常渲染内容/frontmatter 不回归。

## 方案

### Task 1（TDD）：归一输入

- `render(input)`：
```
const safeInput =
  input && typeof input === 'object'
    ? input
    : ({} as RenderEntityInput);
const fields =
  safeInput.fields &&
  typeof safeInput.fields === 'object' &&
  !Array.isArray(safeInput.fields)
    ? safeInput.fields
    : {};
const id = typeof safeInput.id === 'string' ? safeInput.id : '';
const kind = typeof safeInput.kind === 'string' ? safeInput.kind : '';
const title =
  typeof fields.title === 'string' && fields.title ? fields.title : id;
const inbound = Array.isArray(safeInput.inboundEdges) ? safeInput.inboundEdges : [];
const outbound = Array.isArray(safeInput.outboundEdges) ? safeInput.outboundEdges : [];
```
后续用 fields/id/kind/title/inbound/outbound；边属性输出前要求 `edge && typeof edge==='object'` 且 attributes 普通对象（`Object.keys(attrs).length>0`）；content 仅 typeof string。
- `renderIndex(stats)`：
```
const byKind =
  stats && typeof stats === 'object' && stats.byKind &&
  typeof stats.byKind === 'object' && !Array.isArray(stats.byKind)
    ? stats.byKind
    : {};
const recentEdits = stats && Array.isArray(stats.recentEdits) ? stats.recentEdits : [];
```
日期格式化安全：`const d = new Date(edit.updatedAt); const date = Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0,10);`（edit 需对象且字段类型容错）。

### 测试

新增 `app/tests/knowledge/wikiRendererInputGuard.test.ts`：

1. `render({kind:'person', id:'p1'} as never)` 不抛错，包含 `kind: "person"`、`id: "p1"`、`# p1`（旧 fields undefined TypeError）；
2. `render(null as never)` 不抛错返回含 `---` 字符串；
3. `render({kind:'person', id:'p1', fields:{}, outboundEdges:[{type:'rel',to:'x',from:'p1'} as never]})` 不抛错（缺 attributes）；
4. `renderIndex({} as never)` 不抛错且含 `# 📚 知识库索引`、`| 类型 | 数量 |`（旧 byKind undefined TypeError）；`renderIndex({byKind:{person:1}, recentEdits:[{id:'a',title:'A',updatedAt:Number.NaN}]})` 不崩（无效日期不回归崩溃）；正常 renderIndex 有 subject 表行不回归。

## 验收标准

- 非对象/缺字段/坏边/坏日期不抛错；正常渲染不回归；
- 回归测试先红后绿，知识库既有测试全绿，修改文件 ESLint 0 error；
- 文档记录实施结果并注明 `Fixes #1471`。

## 实施结果（2026-12-27）

- WikiRenderer.render 归一输入/fields/id/kind/title/边数组，边对象与 attributes 校验后输出；renderIndex 归一 byKind/recentEdits 并安全格式化无效日期；null/缺失字段/缺 attributes 不再 TypeError，正常 frontmatter/索引渲染不回归。
- 新增 `app/tests/knowledge/wikiRendererInputGuard.test.ts`（1 pass）。
- 关联 issue：#1471（提交 `Fixes #1471` 后关闭）。

