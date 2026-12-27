# tool_search 关键词检索支持 wire 安全名修复方案

- Issue: [#724](https://github.com/cocosoft/Liri/issues/724) `[bug][tools] tool_search 关键词检索不支持 wire 安全名，按模型可见名搜索冒号命名空间工具为空`
- 日期：2026-12-27
- 状态：**已完成**（#724 已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| 关键词查询 `calendar_add`（模型可见的 wire 安全名）搜不到真名 `calendar:add` 的工具 | 快速精确匹配与 `scoreTermAgainstTool` / 必需词预过滤都直接对真名调用 `parseToolName()`，冒号未归一为分隔符；`calendar_add` 与 `calendar:add` 不互相匹配 |

**成功标准**：`searchToolsWithKeywords('calendar_add', [calendar:add], n)` 命中 `calendar:add`；`'calendar add'` 等原有查询不回归。

## 2. 实施原则

- 复用既有 `toWireToolName()`（与下发给模型的 wire 名同一变换），不新造名字归一逻辑；
- 只影响关键词评分/匹配，不改检索面（仍排除归档工具）与输出结构；
- TDD：先写 `calendar_add` 查询用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolSearchCoverage.test.ts` 新增：假的 `calendar:add` 工具，`searchToolsWithKeywords('calendar_add', ...)` 期望 `['calendar:add']`，并验证 `'calendar add'` 命中。

### Task 2（GREEN）

- `scoreTermAgainstTool()` 与 `requiredTerms` 预过滤：`parseToolName(toWireToolName(tool.name))`；
- 快速精确匹配：同时比较 `t.name.toLowerCase()` 与 `toWireToolName(t.name).toLowerCase()`。

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts`
- 目标文件 ESLint / `tsc --noEmit`
- 提交（`Fixes #724`）、关闭 issue、回填结果

## 4. 质量保证

- 覆盖 wire 安全名与空格分词两种查询；现有 PDF/中文/泛词/MCP 等关键词测试全量回归；
- 不改变 `parseToolName` 对 MCP/CamelCase 的既有语义（`toWireToolName` 幂等）。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| 归一后工具名 parts 从 `calendar:add` 变为 `calendar` / `add`，改变既有排序 | 仅改善冒号工具召回，普通/下划线/CamelCase/MCP 名字 `toWireToolName` 为恒等 ⇒ 零影响 |

## 6. 明确不做

- 不改 select 分支（#704 已修）；
- 不改 `diagnoseMissingTool` 的 reason 枚举与诊断结构。

## 7. 实施结果

- 修复提交：`c12cd76ef fix(tools): match wire-safe names in tool_search keyword search (fixes #724)`
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：快速精确匹配同时比较真名与 `toWireToolName(t.name)`；`scoreTermAgainstTool()` 与必需词预过滤改为对 `toWireToolName(tool.name)` 调用 `parseToolName()`；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增 `calendar_add` 与 `calendar add` 关键词命中 `calendar:add` 回归用例。
- 测试（TDD 先 RED 后 GREEN）：`toolSearchCoverage` + 可见性报表/覆写 → **67 pass / 0 fail**（1720 expect）；RED 阶段 `calendar_add` 返回空数组。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#724。
