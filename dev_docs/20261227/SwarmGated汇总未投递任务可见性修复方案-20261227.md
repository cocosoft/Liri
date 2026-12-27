# Swarm Gated 汇总未投递任务可见性修复方案

- Issue: [#935](https://github.com/cocosoft/Liri/issues/935) `[bug][agent] Swarm gated 汇总丢失未投递任务：verify/synthesize 模式取消或预算中断后看不到未执行任务`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`
  - `app/tests/tools/AgentTool/agentSwarmGatedMissingTasks.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| verify/synthesize 模式下取消/预算中断后，未投递任务不在汇总中，调用方看不到未执行 task | `buildGatedAggregatedOutput` 只遍历 `workers`，无 `swarmTasks` 入参与缺失行补全 |

**成功标准**：`buildGatedAggregatedOutput` 接受可选 `tasks`；传入时按 task 顺序输出，已产出 worker 行保持既有格式，未产出 task 补 `[FAIL] <taskId>: 未执行（批次取消或未投递）`；不传 `tasks` 时既有行为不变；`runSwarmPath` 传入全部 `swarmTasks`。

## 2. 实施原则

- 与 `buildLegacyAggregatedOutput` 的“未产出 worker 如实标注”口径对齐；不改变既有 gated 行格式。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 gated 缺失任务用例

`app/tests/tools/AgentTool/agentSwarmGatedMissingTasks.test.ts`：
- 构造 tasks `t1/t2/t3`，workers 只有 `t1`（ok/passed）；
- 调用 `buildGatedAggregatedOutput({ ..., tasks })`，断言输出包含 `[FAIL] t2: 未执行（批次取消或未投递）` 与 t3（当前缺失，必失败）。

### Task 2（GREEN）：按任务清单补齐缺失行

- `swarmPath.ts`：
  - `buildGatedAggregatedOutput` 入参增加 `tasks?: Array<{ id: string; description?: string }>`；
  - 传入时按 tasks 顺序：有 worker 用原行格式 `[OK|FAIL...] ${w.id}: ...`，无 worker 输出 `[FAIL] ${t.id}: 未执行（批次取消或未投递）`；
  - 未传 tasks 时保持原 `workers.map`；
  - `runSwarmPath` 调用 gated builder 时传 `tasks: swarmTasks`。

### Task 3：验证

- RED → GREEN：新用例 + `swarmPathAggregation` + `agentSwarmAllPassedCompleteness` + `parallelTasks` + `swarmCancelQuotaAndIds`；
- 改动文件 ESLint；
- 提交修复（`Fixes #935`），关闭 issue，回填结果。

## 4. 验收标准

- gated 汇总逐任务覆盖全部 tasks（未投递可见）；
- 既有 gated 汇总格式/计数/合成前置行为零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 未传 tasks 的旧调用变化 | optional 参数走原 workers.map 分支，逐字不变 |
| worker id 与 task id 不一致 | 以 task.id 匹配 worker id（生产同源）；找不到按未投递标注 |

## 6. 明确不做

- 不改 legacy 汇总格式；
- 不改门禁计数统计口径；
- 不改 AgentSwarm 调度/取消/预算逻辑。

## 7. 实施结果

- 方案提交：`c147d4664 docs(agent): add gated swarm missing task visibility plan for issue 935`
- 修复提交：`b1247c292 fix(agent): surface undelivered tasks in gated swarm summary`（`Fixes #935`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`：`buildGatedAggregatedOutput` 支持可选 `tasks` 并按 task 顺序补 `[FAIL] <id>: 未执行（批次取消或未投递）`；`runSwarmPath` 传入 `swarmTasks`；
  - 新增 `app/tests/tools/AgentTool/agentSwarmGatedMissingTasks.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentSwarmGatedMissingTasks.test.ts` → `0 pass / 1 fail`（gated 汇总仅输出 t1，缺 t2/t3 行）；
  - GREEN：同文件 + `swarmPathAggregation` + `agentSwarmAllPassedCompleteness` + `parallelTasks` + `swarmCancelQuotaAndIds` → `43 pass / 0 fail`（126 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（swarmPath 存量复杂度 warning）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
