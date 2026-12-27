# tool_search 精确匹配真实名优先修复方案

- Issue: [#789](https://github.com/cocosoft/Liri/issues/789) `[bug][tools] tool_search 关键词精确匹配未遵循真实名优先，别名持有者在先时选错工具`
- 日期：2026-12-27
- 状态：**已完成**（#789 已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| 关键词精确查询真实名时，别名持有者排在候选数组前面会返回别名持有者 | `#774` 把真名/别名合并进同一个 `candidateTools.find()`，未按「真实名优先」排序 |

**成功标准**：精确匹配先查真名 / wire 名，未命中再查别名；与 `findToolByName` / `ToolRegistry.getTool` 口径一致。

## 2. 实施原则

- 仅调整快速精确匹配顺序，不改评分/泛词/别名过滤逻辑；
- TDD：先加「别名持有者在前仍返回真实工具」用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）

`toolSearchCoverage.test.ts` 新增：`aliasHolder`（别名 `shared_name`）排在 `shared_name` 真实工具之前，`searchToolsWithKeywords('shared_name', [aliasHolder, realTool], 5)` 期望 `['shared_name']`。

### Task 2（GREEN）

`searchToolsWithKeywords()` 快速路径：
```ts
const exactMatch =
  candidateTools.find(
    (t) =>
      t.name.toLowerCase() === queryLower ||
      toWireToolName(t.name).toLowerCase() === queryLower
  ) ??
  candidateTools.find((t) =>
    searchableToolAliases(t).some((alias) => alias.toLowerCase() === queryLower)
  );
```

### Task 3：验证与收尾

- `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts`
- 目标文件 ESLint / `tsc --noEmit`
- 提交（`Fixes #789`）、关闭 issue、回填结果

## 4. 质量保证

- 保留 `#774` 别名命中（read_file / 查看日程）与 legacy alias-only 排除行为；
- 与 `toolNameResolution.test.ts` 的真实名优先不变式一致。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| 别名查不到真实名时无法命中 | 别名查询作为第二阶段 fallback，保留所有非冲突别名命中 |

## 6. 明确不做

- 不改 `ToolRegistry` 别名守卫；
- 不改评分阶段排序算法。

## 7. 实施结果

- 修复提交：`27f2a2d16 fix(tools): prefer exact real tool names over aliases in tool_search keywords (fixes #789)`
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：快速精确匹配拆为「真名 / wire 名优先」+「别名 fallback」两阶段；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增别名持有者在前仍返回真实工具的回归用例。
- 测试（TDD 先 RED 后 GREEN）：`toolSearchCoverage` + 可见性报表/覆写 → **70 pass / 0 fail**（1730 expect）；RED 阶段返回 `alias_holder`。
- Lint：改动文件 ESLint 通过（0 error / 0 warning）；类型检查 `app` 本组文件无错误。
- 关闭 issue：#789。
