# tool_search select 支持 wire 安全名修复方案

- Issue: [#704](https://github.com/cocosoft/Liri/issues/704) `[bug][tools] tool_search select 不支持 wire 安全名，冒号命名空间工具按模型可见名选择失败`
- 日期：2026-12-27
- 状态：**已完成**（#704 已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| 模型用 `select:calendar_add`（wire 安全名）选不到真名 `calendar:add` 的工具，返回 `not_registered` | `select:` 分支用 `findToolByName(searchableTools, name)`，而 wire 别名只登记在 `ToolRegistry.aliases`，不在 `tool.aliases` 数组；`findToolByName` 读不到注册表别名映射 |

**成功标准**：`select:<真名>`、`select:<工具别名>`、`select:<wire 安全名>` 都能命中同一注册工具并返回真名详情；归档排除语义不变。

## 2. 实施原则

- 复用注册表唯一解析入口 `registry.getTool(name)`（真实名优先 / 工具 aliases / wire 别名），不新造别名解析逻辑；
- 命中结果仍须存在于 `searchableTools`（保持归档排除与搜索结果一致性）；
- TDD：先注册冒号命名空间假工具并写 `select:calendar_add` 用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolSearchCoverage.test.ts` 新增：注册 `calendar:add` 假工具（无显式 wire 别名），调用 `select:calendar_add` ⇒ 期望 `matches=['calendar:add']`、`details[0].name='calendar:add'`；测试后清理。

### Task 2（GREEN）

`ToolSearchTool.execute()` 的 `select:` 分支：
```ts
const resolved = registry.getTool(toolName);
const tool =
  resolved && searchableTools.includes(resolved)
    ? resolved
    : findToolByName(searchableTools, toolName);
```
不命中诊断仍按原路径；保留候选提示与发现记录（记录真名）。

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts`
- 目标文件 ESLint / `tsc --noEmit`（记录无关并发错误）
- 提交（`Fixes #704`）、关闭 issue、回填结果

## 4. 质量保证

- 覆盖 wire 安全名路径，既有 `select:vfs` / `select:read_vfs` / `select:Music_Generate` 等用例回归通过；
- 归档工具仍不会被 `select:` 绕过（`searchableTools` 过滤保持）。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| `getTool` 解析到归档工具绕过检索面排除 | 用 `searchableTools.includes(resolved)` 二次校验 |
| 解析结果与 `findToolByName` 真实名优先口径不一致 | `ToolRegistry.getTool()` 本身就是先真名再别名，与 `findToolByName` 同口径 |

## 6. 明确不做

- 不改 `ToolRegistry` 的别名登记与 wire 名冲突策略；
- 不改关键词检索算法与 `diagnoseMissingTool` 的枚举。

## 7. 实施结果

- 修复提交：`5bccf038a fix(tools): resolve wire-safe names in tool_search select (fixes #704)`
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：新增 `resolveToolForSelect()`（优先 `registry.getTool(name)` 解析真实名/别名/wire 安全名，校验仍在 `searchableTools` 内，回落 `findToolByName`），select 分支改用它；抽出 helper 保持 `execute` 复杂度不越界；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增 `select:calendar_add` 命中真名 `calendar:add` 回归用例。
- 测试（TDD 先 RED 后 GREEN）：`toolSearchCoverage` + 可见性报表/覆写 → **66 pass / 0 fail**（1718 expect）；RED 阶段返回 `matches: []` + `not_registered`。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#704。
