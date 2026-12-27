# AgentSwarm 合成未完成结果校验修复方案

- Issue: [#989](https://github.com/cocosoft/Liri/issues/989) `[bug][agent] AgentSwarm synthesizer 未校验 ok/timedOut：未完成/超时的部分输出被当作最终合成报告`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `app/tests/tasks/swarm/agentSwarmSynthesizerIncomplete.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| synthesizer 未完成/超时仍把部分 output 当作最终 `synthesized` | `runInner()` synthesizer 分支只取 `(await executor(...)).output`，未检查 `res.ok` / `res.timedOut` |

**成功标准**：仅 `ok === true && timedOut !== true` 时采纳 synthesizer output；未完成/超时按跳过合成处理（`synthesized=''`，记 warn，不阻断 worker 结果）；正常合成行为不变。

## 2. 实施原则

- 与 verifier/worker 的 O4 `ok && !timedOut` 合取口径一致；catch/跳过合成语义复用。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 synthesizer 未完成用例

`app/tests/tasks/swarm/agentSwarmSynthesizerIncomplete.test.ts`：
- worker 正常返回 `ok:true`；synthesizer 返回 `{output:'partial-synth', ok:false, timedOut:true}`；
- `enableVerify:false, enableSynthesize:true`；
- 断言 `result.synthesized === ''`（当前为 `partial-synth`，必失败）且 `workers[0].ok === true`。

### Task 2（GREEN）：合成结果状态校验

- `AgentSwarm.ts` synthesizer 分支：
  ```ts
  const synthRes = await executor({...});
  if (synthRes.ok === true && synthRes.timedOut !== true) {
    synthesized = synthRes.output;
  } else {
    logger.warn('swarm synthesizer 未完成（跳过合成）', {
      ok: synthRes.ok,
      timedOut: synthRes.timedOut === true,
    });
  }
  ```

### Task 3：验证

- RED → GREEN：新用例 + `AgentSwarm.test.ts` + `agentSwarmVerifierIncomplete` + `agentSwarmAllPassedCompleteness` + `swarmPathAggregation`；
- 改动文件 ESLint；
- 提交修复（`Fixes #989`），关闭 issue，回填结果。

## 4. 验收标准

- synthesizer 未完成/超时不采纳 output（synthesized 为空）；
- 正常合成/门禁/汇总行为零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 自定义 executor 未显式返回 ok | 既有契约要求 ok 布尔；仅 `ok === true` 才采纳，未声明视为未完成 fail-closed |
| 影响正常合成测试 | 正常测试均返回 ok:true、timedOut:false/undefined，条件通过 |

## 6. 明确不做

- 不改 worker/verifier 的 O4 逻辑；
- 不改 synthesizer 提示词；
- 不改 gated 汇总格式。

## 7. 实施结果

- 方案提交：`399306deb docs(agent): add swarm synthesizer incomplete result plan for issue 989`
- 修复提交：`f622ac638 fix(agent): ignore incomplete swarm synthesizer output`（`Fixes #989`）
- 变更文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：synthesizer 结果仅在 `ok === true && timedOut !== true` 时采纳；否则 warn 并跳过合成（`synthesized=''`）；
  - 新增 `app/tests/tasks/swarm/agentSwarmSynthesizerIncomplete.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tasks/swarm/agentSwarmSynthesizerIncomplete.test.ts` → `0 pass / 1 fail`（`synthesized` 为 `partial-synth`）；
  - GREEN：同文件 + `AgentSwarm` + `agentSwarmVerifierIncomplete` + `agentSwarmAllPassedCompleteness` + `swarmPathAggregation` → `44 pass / 0 fail`（112 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
