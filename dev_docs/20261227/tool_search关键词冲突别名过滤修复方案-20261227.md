# tool_search 关键词冲突别名过滤修复方案

- Issue: [#804](https://github.com/cocosoft/Liri/issues/804) `[bug][tools] tool_search 关键词评分仍使用注册表已跳过的冲突别名，选错工具`
- 日期：2026-12-27
- 状态：**已完成**（#804 已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| 别名持有者声明其他工具真实名作为别名时，关键词检索仍按该冲突别名命中并选错工具 | `#774` 的 `searchableToolAliases()` 只看单工具 `tool.aliases`（排除 legacy 旧名），未按 `ToolRegistry` 别名守卫过滤「撞真实名 / 别名互撞」 |

**成功标准**：关键词检索只使用注册表口径下的「生效别名」；冲突别名不参与精确匹配、评分、泛词 df 与必需词预过滤；既有别名/真实名优先/legacy 排除行为不回归。

## 2. 实施原则

- 在 `searchToolsWithKeywords()` 入口基于全部 `candidateTools` 一次计算生效别名表（真实名/wire 名占用优先、别名先到先得），与 `ToolRegistry.registerTool()` 语义一致；
- 不修改 `ToolRegistry` 本身；`scoreTermAgainstTool()` 接收该工具的生效别名列表；
- TDD：先加多词查询复现用例（RED），再最小重构（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolSearchCoverage.test.ts` 新增：`aliasHolder`（`aliases:['shared_name']`）排在 `shared_name` 真实工具之前，`searchToolsWithKeywords('shared_name alias', [aliasHolder, realTool], 5)` 不包含 `alias_holder`（当前返回 `['alias_holder']`）。

### Task 2（GREEN）

- 新增 `resolveActiveSearchAliases(tools)`：收集真实名 + wire 名占用集，遍历工具按声明顺序接受非 legacy、非占用、未被先前工具占用的别名；
- 精确匹配 / `parsedToolNames()` / `scoreTermAgainstTool()` / `requiredTerms` 预过滤均改用 `aliasesByTool.get(tool.name)`；
- 删除单工具 `searchableToolAliases()`。

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts`
- 目标文件 ESLint / `tsc --noEmit`
- 提交（`Fixes #804`）、关闭 issue、回填结果

## 4. 质量保证

- 覆盖冲突别名多词查询；既有 `read_file`/`cat`/`查看日程` 命中、`read_vfs` 排除、`#789` 真实名优先、wire-safe 名用例全量回归。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| 候选数组顺序与注册表插入顺序不一致导致别名归属不同 | 调用方 `searchableTools` 来自 `registry.getTools().values()`（插入顺序）；纯函数测试也按数组顺序约定先到先得 |

## 6. 明确不做

- 不改 `ToolRegistry` 注册逻辑与别名冲突告警；
- 不改 `scoreTermAgainstTool` 的评分权重。

## 7. 实施结果

- 修复提交：`bd33232be fix(tools): filter conflicting aliases in tool_search keyword scoring (fixes #804)`
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：新增 `resolveActiveSearchAliases()`（真实名/wire 名占用优先、别名先到先得、排除 legacy），精确匹配 / 评分 / df / 必需词预过滤全部改用生效别名表；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增冲突别名不参与评分的回归用例（4 候选使冲突名不为泛词，验证只返回真实工具）。
- 测试（TDD 先 RED 后 GREEN）：`toolSearchCoverage` + 可见性报表/覆写 → **71 pass / 0 fail**（1731 expect）；修复前冲突别名持有者会被返回。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#804。
