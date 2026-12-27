# 笔记 frontmatter 块列表标签修复方案

- Issue: [#1205](https://github.com/cocosoft/Liri/issues/1205) `[bug][notes] Markdown frontmatter 块列表 tags 无法解析且更新标签时残留旧列表项损坏 frontmatter`
- 日期：2026-12-27
- 状态：待实施
- 关联文件：
  - `app/src/infrastructure/http/handlers/notebook-store.ts`
  - `packages/tool-code/src/tool-code/notebook/NoteSearch.ts`
  - `app/tests/http/notebookBlockTags.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 块列表 tags 解析为空；更新 tags 后旧 `- item` 行残留损坏 frontmatter | frontmatter 解析仅支持单行 key:value；upsert 仅过滤 `tags:` 行 |

**成功标准**：块列表 tags 可解析/过滤/搜索；写入 tags 后 frontmatter 无旧列表行且其它字段/正文保留。

## 2. 实施原则

- `parseFrontmatterFields`（store）与 `parseSimpleFrontmatter`（NoteSearch）支持 `tags:` 后缩进 `- item` 块列表，将项汇总为逗号串交由 tags 归一化；
- `upsertMarkdownTags` 删除 `tags:` 行及其后续 `- item` 块列表行，再写规范单行 `tags: "..."`；
- 保持流式数组/单行字符串解析能力；
- TDD：先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `notebookBlockTags.test.ts`

1. 块列表 tags（含引号项）列表/详情解析正确，`?tag=alpha` 命中；
2. `searchNotesInStore` / `searchNoteKnowledgeBucket` 能识别块列表标签并过滤；
3. 更新 tags 为 `['gamma']` 后原 `- alpha`/`- beta` 行被移除，`tags: "gamma"` 写入，title 字段与正文保留；
4. 流式数组/单行字符串标签不回归。

### Task 2（GREEN）：解析与替换

- `notebook-store.ts`：frontmatter 解析支持块列表；`upsertMarkdownTags` 清理旧标签块；
- `NoteSearch.ts`：`parseSimpleFrontmatter` 同步支持块列表。

### Task 3：验证

- `cd app && bun test tests/http/notebookBlockTags.test.ts tests/http/notebookTagsYaml.test.ts tests/http/notebookHandlers.security.test.ts tests/tools/notebookSearch.test.ts`
- 目标文件 typecheck / ESLint
- 提交修复（`Fixes #1205`），关闭 Issue，回填「实施结果」。

## 4. 质量保证

- 覆盖块列表解析、过滤、搜索与写入清理；
- 流式数组/单行标签既有测试通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 非 tags 字段块列表被误解 | 通用键值仍保持原语义；块列表项仅聚合为逗号串，仅 tags 消费 |

## 6. 明确不做

- 不引入完整 YAML 解析器；
- 不改标签值归一化上限语义。

## 7. 实施结果

（待回填）
