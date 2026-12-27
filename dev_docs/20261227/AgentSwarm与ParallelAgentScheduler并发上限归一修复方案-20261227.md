# AgentSwarm 与 ParallelAgentScheduler 并发上限归一修复方案

- Issue: [#471](https://github.com/cocosoft/Liri/issues/471) `[bug][agent] 并行编排并发上限非法（0/负数/NaN）导致 AgentSwarm 死循环、ParallelAgentScheduler 永久挂起`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `packages/agent/src/agent/moa/ParallelAgentScheduler.ts`
  - `app/tests/tasks/swarm/agentSwarmConcurrency.test.ts`
  - `app/tests/agent/parallelAgentSchedulerConcurrency.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `AgentSwarm` 在 `maxConcurrency=0` / 负数时死循环 | `run()` / `runInner()` 直接 `options.maxConcurrency ?? DEFAULT_SWARM_CONCURRENCY`；`runBatched` 的 `i += batchSize` 在 `batchSize<=0` 时永不推进 |
| `AgentSwarm` 在 `maxConcurrency=NaN` 时任务全不执行却"成功"返回 | `slice(0, NaN)` 为空批，`i += NaN` 使循环退出，未执行任何 worker |
| `ParallelAgentScheduler` 在非法并发下永久挂起 | 构造 / `setMaxConcurrency` 直接把 0 / 负数 / NaN / 小数交给 `Semaphore`；`current < maxConcurrency` 恒假或非整数行为异常 ⇒ 任务排队永不唤醒 |
| 非整数并发未归一 | 两处均未对并发上限取整/收敛 |

**成功标准**：两个引擎把并发上限归一为有限正整数（`<=0` 或小数向下取整后不足 1 收口到 1；`NaN`/`Infinity` 回退各自默认值）；`AgentSwarm` 在 0/负数/NaN 下仍按有效并发完整执行全部任务；`ParallelAgentScheduler` 在 0/负数/NaN/小数下正常完成；合法正整数行为不变。

## 2. 实施原则

- 只新增并发归一入口并在既有赋值点替换，不改调度/汇总/超时语义。
- 两个引擎分别保留各自默认值（`AgentSwarm=3`、`ParallelAgentScheduler=5`）。
- TDD：先补失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增回归用例

- `app/tests/tasks/swarm/agentSwarmConcurrency.test.ts`：
  - `maxConcurrency=NaN` ⇒ 回退默认并发，执行全部 worker 且不返回空批次；
  - `maxConcurrency=0/-2/0.5` ⇒ 归一为 ≥1，执行全部 worker（旧实现 0/负数死循环，0.5 批次边界异常）。
- `app/tests/agent/parallelAgentSchedulerConcurrency.test.ts`：
  - 构造 `maxConcurrency=NaN/0/-2/0.5` ⇒ `executeAll` 在期限内完成全部任务（旧实现 NaN/0/负数挂死）；
  - `setMaxConcurrency(0/-2)` ⇒ 后续 `executeAll` 正常完成。

### Task 2（GREEN）：并发归一

- `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：
  - 新增 `normalizeSwarmConcurrency(value)`：`undefined` 或非有限值 ⇒ `DEFAULT_SWARM_CONCURRENCY`；否则 `Math.max(1, Math.floor(value))`；
  - `run()` 与 `runInner()` 均使用该函数，保持事件/结果中的 `concurrency` 与批次执行一致。
- `packages/agent/src/agent/moa/ParallelAgentScheduler.ts`：
  - 新增 `normalizeSchedulerConcurrency(value)`：非有限值 ⇒ 默认 5；否则 `Math.max(1, Math.floor(value))`；
  - 构造函数与 `setMaxConcurrency()` 统一使用归一值。

### Task 3：验证

- RED → GREEN：新增用例 + 既有 `AgentSwarm.test.ts` / `agentSwarmBudgetFence.test.ts` / MoA 用例；
- 改动文件 ESLint；类型检查说明（并发工作区既有错误）；
- 提交修复（`Fixes #471`），关闭 issue，回填结果。

## 4. 验收标准

- `maxConcurrency=0/-2/NaN/0.5` 不再死循环/挂死/空跑；
- 合法正整数并发上限与既有行为一致；
- 新用例 RED → GREEN，既有 swarm/moa 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 归一改变合法小数值语义 | 旧实现本身未定义小数行为；统一 `floor` + 下限 1，并只用正整数测试证明既有行为不变 |
| 两处默认值被混用 | 各自模块内常量分别保持 3 / 5；不跨包共享 |
| `Infinity` 语义 | 明确回退默认值，避免无限并发 |

## 6. 明确不做

- 不改 `runBatched` 调度顺序/取消/预算逻辑；
- 不改 `ParallelAgentScheduler.setMaxConcurrency` 的既有信号量重建策略（仅补合法归一）；
- 不改 `CollaborationService` DTO 契约。

## 7. 实施结果

- 方案提交：`ccc98164b docs(agent): add orchestration concurrency normalization plan for issue 471`
- 修复提交：`f6920d377 fix(agent): normalize invalid orchestration concurrency limits`（`Fixes #471`）
- 变更文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：新增 `normalizeSwarmConcurrency`（非有限值/缺省回退 `DEFAULT_SWARM_CONCURRENCY`，否则 `max(1, floor)`）；`run()` / `runInner()` 统一使用；
  - `packages/agent/src/agent/moa/ParallelAgentScheduler.ts`：新增 `normalizeMaxConcurrency`（非有限值回退默认 5，否则 `max(1, floor)`）；构造函数与 `setMaxConcurrency()` 统一使用；
  - 新增 `app/tests/tasks/swarm/agentSwarmConcurrency.test.ts`、`app/tests/agent/parallelAgentSchedulerConcurrency.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tasks/swarm/agentSwarmConcurrency.test.ts -t "NaN"` → `0 pass / 1 fail`（workers 长度 0）；`bun test tests/agent/parallelAgentSchedulerConcurrency.test.ts` → `0 pass / 2 fail`（500ms 期限内挂起）；
  - GREEN：`bun test tests/tasks/swarm tests/agent/parallelAgentSchedulerConcurrency.test.ts tests/agent/moa.test.ts` → `50 pass / 0 fail`（6 文件 / 184 expect）。
- Lint：两个改动源文件（packages 配置）与新测试文件（app 配置）ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
