# tool_search 别名检索与功能开关提示修复方案

- Issues:
  - [#774](https://github.com/cocosoft/Liri/issues/774) `[bug][tools] tool_search 关键词检索忽略工具声明的别名（含中文/模型惯用别名）`
  - [#775](https://github.com/cocosoft/Liri/issues/775) `[bug][tools] tool_search 功能开关关闭提示误称需要重启，实际下一轮即生效`
- 日期：2026-12-27
- 状态：**已完成**（#774 / #775 均已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| Issue | 缺陷 | 根因 |
|---|---|---|
| #774 | 关键词搜索 `read_file` / `查看日程` 等声明别名无结果 | `searchToolsWithKeywords` / `scoreTermAgainstTool` 只解析工具真名，从未读取 `tool.aliases` |
| #775 | 功能开关关闭诊断提示「开启并重启后可用」 | 文案与实际 `resolveOptInFeatureGate` 每轮现读（开启下一轮即生效、无需重启）不一致 |

**成功标准**：关键词检索与 `select:` 一样支持声明别名（排除 legacy alias-only 旧名）；`feature_gate_off` 提示明确无需重启、下一轮生效。

## 2. 实施原则

- 别名检索复用 `tool.aliases` 与既有 `toWireToolName()` / `parseToolName()`，不新建别名存储；
- `LEGACY_ALIAS_TOOL_NAMES`（如 `read_vfs`）按既有契约继续走 `alias` 诊断，不作为可用工具返回；
- TDD：两个 issue 均先补失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolSearchCoverage.test.ts` 新增：
- 关键词 `read_file` / `cat` 命中 `file_read`（带别名假工具）；中文别名 `查看日程` 命中 `calendar:add`；
- `vfs` 带 legacy alias `read_vfs` ⇒ 关键词 `read_vfs` 仍返回 `[]`；
- `FEATURE_BROWSER=false` 下 `select:browser` ⇒ `reason='feature_gate_off'` 且 hint 含「下一轮」、不含「重启」。

### Task 2（GREEN）

`ToolSearchTool.ts`：
- 抽 `searchableAliases(tool)`：`tool.aliases` 去掉 `LEGACY_ALIAS_SET`；
- 精确匹配、`scoreTermAgainstTool()`、`requiredTerms` 预过滤均纳入 `searchableAliases`（真名与别名都经 `toWireToolName` + `parseToolName`，名匹配取最高分）；
- 两处 `feature_gate_off` hint 改为「……在「功能开关」中开启后下一轮即可见，无需重启」。

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts`
- 目标文件 ESLint / `tsc --noEmit`
- 提交（`Fixes #774, Fixes #775`）、关闭 issue、回填结果

## 4. 质量保证

- 别名用例覆盖英文/中文/下划线；legacy alias-only 不回归；
- 原有关键词覆盖率、PDF 否定句、wire 安全名、可见性解释用例全量回归。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| 族工具 legacy alias 被当作可用工具返回，破坏 `alias` 诊断 | `searchableAliases` 显式排除 `LEGACY_ALIAS_SET` |

## 6. 明确不做

- 不改 `ToolRegistry` 别名解析与冲突守卫；
- 不改语法/行为开关本身（仅修正提示文案）。

## 7. 实施结果

- 修复提交：`97223ccd7 fix(tools): support declared aliases in tool_search keywords and correct feature gate hint (fixes #774, fixes #775)`
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：新增 `searchableToolAliases()` / `parsedToolNames()` / `scoreParsedNameAgainstTerm()`；精确匹配、评分与必需词预过滤纳入声明别名（排除 legacy alias-only 旧名）；两处 `feature_gate_off` hint 改为「功能开关里开启后下一轮即可见，无需重启」；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增 `read_file` / `cat` / `查看日程` 命中、`read_vfs` 不命中、`feature_gate_off` hint 文案回归用例。
- 测试（TDD 先 RED 后 GREEN）：`toolSearchCoverage` + 可见性报表/覆写 → **69 pass / 0 fail**（1729 expect）；RED 阶段别名查询返回空、提示含「开启并重启」。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#774、#775。
