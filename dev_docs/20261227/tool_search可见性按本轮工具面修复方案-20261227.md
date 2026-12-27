# tool_search 可见性解释按本轮工具面修复方案

- Issue: [#650](https://github.com/cocosoft/Liri/issues/650) `[bug][tools] tool_search 可见性解释忽略本轮 context.visibleToolNames，与真实工具面不一致`
- 日期：2026-12-27
- 状态：**已完成**（#650 已关闭）
- 关联文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`
  - `app/tests/tools/toolSearchCoverage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|---|---|
| `tool_search` 的 `autoDisclosed` / `notAutoDisclosedReasons` 与模型本轮真实可见面不一致 | `buildToolDetail()` 只读默认 `taskType='default'` 的可见性报表，忽略执行上下文已注入的 `context.visibleToolNames`（流式与 TAOR 两条主链均已提供） |

**成功标准**：上下文提供 `visibleToolNames` 时以其为唯一事实源判定 `autoDisclosed`；未提供时保持既有报表口径；未自动下发且报表原因为空时给出非空兜底提示。

## 2. 实施原则

- 判据优先使用执行上下文事实（本轮最终 `toolDefinitions` 名单），报表仅作无上下文时的兜底与原因补充；
- 零行为变更：旧调用方/单测不传 `visibleToolNames` ⇒ 逐字保持现状；
- TDD：先补上下文用例（RED），再最小实现（GREEN）。

## 3. 任务分解

### Task 1（RED）

在 `app/tests/tools/toolSearchCoverage.test.ts` 新增：
- 上下文 `visibleToolNames: ['image_generate']` ⇒ `select:image_generate` 的 `detail.autoDisclosed === true`、`notAutoDisclosedReasons === []`；
- 上下文 `visibleToolNames: []` 且选中运行期探针（无报表条目）⇒ `autoDisclosed === false` 且 `notAutoDisclosedHint` 非空；
- 不传 `visibleToolNames` 时旧口径不变（既有用例覆盖）。

### Task 2（GREEN）

`ToolSearchTool.ts`：
- `buildToolDetail(tool, visibility, visibleToolNames?)`；
- 提供上下文集合 ⇒ `autoDisclosed = set.has(tool.name)`；否则回落 `report?.effective === 'visible' ?? true`；
- `autoDisclosed === false` 时 `reasons` 取报表原因；为空时兜底提示「当前会话的可见工具集不含该工具；仍可按名 / select 直接调用」；
- select / keyword 两个 `details` 分支传入 `context.visibleToolNames`。

### Task 3：验证与收尾

- 运行 `cd app && bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts`
- 目标文件 ESLint、`tsc --noEmit`（记录无关并发错误）
- 提交（`Fixes #650`）、关闭 issue、回填实施结果

## 4. 质量保证

- 覆盖上下文包含/排除/缺省三种情况；运行期探针无报表条目也能正确解释；
- 不改 `tool_search` 检索面、发现记录、诊断枚举与 schema 字段。

## 5. 风险评估

| 风险 | 对策 |
|---|---|
| 上下文 `visibleToolNames` 为空数组被误判为「未提供」 | 用 `undefined` 判断而非长度判断；空数组表示本轮确实无可见工具 |
| 上下文过滤原因不在报表里 | 原因保持报表补充；为空时给通用兜底提示，不伪造具体原因码 |

## 6. 明确不做

- 不改 `visibleToolNames` 注入链（两条主链已提供）；
- 不新增 schema 字段或诊断 reason 枚举。

## 7. 实施结果

- 修复提交：`be065cba7 fix(tools): use context visibleToolNames for tool_search visibility details (fixes #650)`；复核补丁：`353b4a42a fix(tools): normalize tool names when matching tool_search visibleToolNames (fixes #650)`（`context.visibleToolNames` 是 wire-safe 名，比较前须 `toWireToolName(tool.name)` 归一，否则 `workflow:run-template` 等冒号命名空间工具误判）
- 变更文件：
  - `app/src/tools/ToolSearchTool/ToolSearchTool.ts`：`buildToolDetail()` 接收 `context.visibleToolNames`；提供时以本轮真实工具面判定 `autoDisclosed`，未提供时回落既有报表口径；隐藏且报表原因为空时给出非空兜底提示；select / keyword 两处 details 均透传；
  - `app/tests/tools/toolSearchCoverage.test.ts`：新增 #650 回归用例（上下文含工具 ⇒ `autoDisclosed=true`；上下文为空 ⇒ `false` 且有非空提示；冒号命名空间 `workflow:run-template` 对应 wire 名 `workflow_run-template` ⇒ `true`）。
- 测试（TDD 先 RED 后 GREEN）：`bun test tests/tools/toolSearchCoverage.test.ts tests/tools/toolVisibilityReport.test.ts tests/tools/toolVisibilityOverrides.test.ts` → **65 pass / 0 fail**（1716 expect）；RED 阶段 `image_generate` 用例失败（实际 `autoDisclosed=false`），复核补丁的冒号工具用例亦先 RED 后 GREEN。
- Lint：`ToolSearchTool.ts` 与 `toolSearchCoverage.test.ts` ESLint 通过（0 error / 0 warning）。
- 类型检查：`app` `tsc --noEmit` 本组文件无错误（工作区其他并发任务既有错误不属本方案）。
- 关闭 issue：#650。
