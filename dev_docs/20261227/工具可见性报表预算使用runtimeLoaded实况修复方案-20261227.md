# 工具可见性报表预算使用 runtimeLoaded 实况修复方案

- Issue: [#817](https://github.com/cocosoft/Liri/issues/817) `[bug][tools] 可见性报表严格预算未使用 runtimeLoaded 实况，未加载工具占名额导致可见性错判`
- 日期：2026-12-27
- 状态：**已完成**（#817 已关闭）
- 关联文件：
  - `app/src/tools/toolVisibilityReport.ts`
  - `app/tests/tools/toolVisibilityReport.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| 静态 `TOOL_NAMES` 中但本进程未加载的工具（如 MCP 关闭时 `mcp_tool`）仍占用 `coding` / `agent` 严格披露预算名额，导致实际可见的 `config` / `code_run` 在报表被错标 hidden | `keptNames` 候选集未使用 `options.runtimeLoaded`，始终按静态候选集算预算 |

**成功标准**：提供 `runtimeLoaded` 时，已加载条目的可见性/原因与对 `runtimeLoaded` 实际工具集执行 `filterToolsByTask` 全量一致；未加载条目保留既有「静态口径 + `runtimeLoaded:false`」展示且不占预算。

## 2. 实施原则

- `runtimeLoaded` 是「本进程已注册工具」实况；严格预算/过滤按真实候选集计算，动态 MCP 等不在 nameDomain 的已加载工具也会正确占名额；
- 未加载条目继续沿用静态 kept 集合解释（不新增 reason 码、不改既有 `runtimeLoaded` 字段语义）；
- TDD：先加 `runtimeLoaded` 排除 `mcp_tool` 的交叉断言（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolVisibilityReport.test.ts` 新增：
- `loaded = TOOL_NAMES.filter(isToolEnabledByGate && name !== 'mcp_tool')`；
- 对 `taskType` 为 `coding` / `agent`，`resolveToolVisibilityReport({ taskType, runtimeLoaded:new Set(loaded) })` 的每个 `loaded` 条目 `visibleByDefault` 与 `filterToolsByTask(loaded.map(name=>({name})), taskType)` 全量一致；
- 断言 `coding` 的 `config`、`agent` 的 `code_run` 为 visible（修复前 hidden）。

### Task 2（GREEN）

`resolveToolVisibilityReport()`：
- 抽 `computeKept(names)` 辅助；
- `keptNames` = 静态候选集 kept；当提供 `runtimeLoaded` 时，`loadedKeptNames = computeKept([...runtimeLoaded])`；
- 条目遍历时，`runtimeLoaded.has(name)` 的条目使用 `loadedKeptNames`，未加载条目回退 `keptNames`。

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityReportEndpoint.test.ts tests/tools/toolVisibilityOverrides.test.ts tests/tools/toolSearchCoverage.test.ts tests/tools/highRiskToolAudit.test.ts`
- 目标文件 ESLint / `tsc --noEmit`
- 提交（`Fixes #817`）、关闭 issue、回填结果

## 4. 质量保证

- 覆盖 `coding` / `agent` 两任务面全量交叉；不传 `runtimeLoaded` 的既有口径零变化；
- `runtimeLoaded` 为空集合时所有条目仍按静态口径展示 + `runtimeLoaded:false`（#734 语义保留）。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| `runtimeLoaded` 含动态 MCP 名进入 `filterToolsByTask` 触发未知类别告警/预算行为变化 | 这正是真实链路行为；类别判据走既有 `getToolCategory`（动态名归 mcp） |

## 6. 明确不做

- 不把动态 MCP 工具加入报表名字域（既有报表口径限制）；
- 不改 `selectToolsForTurn` / `filterToolsByTask`。

## 7. 实施结果

- 修复提交：`4c9053da9 fix(tools): compute strict disclosure budget from runtimeLoaded tools (fixes #817)`
- 变更文件：
  - `app/src/tools/toolVisibilityReport.ts`：抽出 `computeKept()`；提供 `runtimeLoaded` 时用实际已加载工具集合计算 kept/严格预算，未加载条目回退静态 kept 口径；
  - `app/tests/tools/toolVisibilityReport.test.ts`：新增 `runtimeLoaded` 排除 `mcp_tool` 后 `coding` / `agent` 全量交叉断言（`config` / `code_run` 不再被错标 hidden）。
- 测试（TDD 先 RED 后 GREEN）：相关 5 个后端测试文件 → **76 pass / 0 fail**（2075 expect）；RED 阶段 `config` 被错标 hidden。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#817。
