/**
 * LRO-09 步骤 1b（2026-10-26）：`ToolResultEntry.failureKind` 的生产者接线
 *
 * 背景：熔断只看 `status === 'error'`，把"权限拒绝 / 安全拦截 / 工具报错"混进同一预算，
 * 最不可自愈的那类最快烧完预算（4 秒熔断的实测根因）。分型字段落地的**前提**是所有
 * 生产者按结构化依据写入它；一旦被"顺手删掉"，后续双预算（步骤 3）会静默退回旧行为。
 *
 * 结构断言（源码级）+ 纯函数行为断言（`recordSkippedToolCall` 无依赖，无需 mock）。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  recordSkippedToolCall,
  type ToolRoundResults,
} from '../../src/chat/toolResultPostProcess.js';
import type { ToolCallEntry } from '@modules/query/ReActLoop.js';
import { standardizeCommand } from '@openliri/tool-runtime/bash/commandNormalization';

const POST_PROCESS_SRC = [
  readFileSync(
    new URL('../../src/chat/toolResultPostProcess.ts', import.meta.url),
    'utf8'
  ),
  readFileSync(
    new URL('../../src/chat/toolResultPostProcessSupport.ts', import.meta.url),
    'utf8'
  ),
].join('\n');
// 架构拆分后 ToolExecutionService 拆为多文件，权限拒绝生产者位于执行主体，源断言合并读取
const EXEC_SERVICE_SRC = [
  readFileSync(
    new URL('../../src/chat/services/ToolExecutionService.ts', import.meta.url),
    'utf8'
  ),
  readFileSync(
    new URL(
      '../../src/chat/services/toolExecutionSubcallBase.ts',
      import.meta.url
    ),
    'utf8'
  ),
  readFileSync(
    new URL(
      '../../src/chat/services/toolExecutionExecuteBase.ts',
      import.meta.url
    ),
    'utf8'
  ),
].join('\n');
// T3 stage 2（2026-11-17）：入口预检守卫（含用户「拒绝」终态）外移至该模块
// ⇒ 固定 `permission_denied` 生产者的源码计数必须一并统计两个文件（下同）。
const PREFLIGHT_SRC = readFileSync(
  new URL('../../src/chat/services/toolPreflight.ts', import.meta.url),
  'utf8'
);
// T3 stage 3（2026-11-17）：权限闸门（DENY / 审批通道不可用两处固定 permission_denied）外移
// ⇒ 源码计数再并入该模块。
const PERMISSION_GATE_SRC = readFileSync(
  new URL('../../src/chat/services/permissionGate.ts', import.meta.url),
  'utf8'
);
// T3 stage 6（2026-11-17）：工作区越界分型随严格边界守卫外移到该模块。
const WORKSPACE_GUARD_SRC = readFileSync(
  new URL('../../src/chat/services/workspaceBoundaryGuard.ts', import.meta.url),
  'utf8'
);
const TOOL_LOOP_SRC = readFileSync(
  new URL('../../src/chat/ReActToolLoop.ts', import.meta.url),
  'utf8'
);
// S4（2026-12-11）：工具轮执行主体（PathGuard 逐调用跳过的 `safety_blocked` 生产者）外移
// ⇒ 源码计数须一并统计该文件，否则搬家后断言会因"扫不到"而失败/假绿（AR-3）。
const TOOL_ACT_SRC = readFileSync(
  new URL('../../src/chat/toolActRound.ts', import.meta.url),
  'utf8'
);
const BASH_TOOL_SRC = readFileSync(
  new URL(
    '../../../packages/tool-runtime/src/tool-runtime/bash/BashTool.ts',
    import.meta.url
  ),
  'utf8'
);
const AGENT_TOOL_SRC = readFileSync(
  new URL(
    '../../../packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts',
    import.meta.url
  ),
  'utf8'
);
const AGENT_FAILURE_KIND_SRC = readFileSync(
  new URL(
    '../../../packages/tool-agent/src/tool-agent/AgentTool/agentFailureKind.ts',
    import.meta.url
  ),
  'utf8'
);
// P1（2026-11-03）：权限判定的**唯一入口**（主链与 HTTP 路径共用）；
// `denyInfo` 的结构化类型声明随判定收敛搬到这里（不再散落在各调用方）。
const AUTHORIZE_SRC = readFileSync(
  new URL(
    '../../../packages/infra/src/permission/authorizeToolCall.ts',
    import.meta.url
  ),
  'utf8'
);

function makeCall(id = 'tc1', name = 'file_write'): ToolCallEntry {
  return { id, name, input: { file_path: 'a.txt' } };
}

describe('failureKind 生产者接线（LRO-09 步骤 1b）', () => {
  it('跳过调用：显式分类写入 results，且 processedResults 双写配对完整', () => {
    const round: ToolRoundResults = { results: [], processedResults: [] };
    recordSkippedToolCall(
      round,
      makeCall(),
      '路径被安全护栏拦截',
      'safety_blocked'
    );

    expect(round.results).toHaveLength(1);
    expect(round.results[0].failureKind).toBe('safety_blocked');
    expect(round.results[0].status).toBe('error');
    // PAIR-FILL：assistant 的 tool_calls 必须都有对应 tool 结果，否则 400
    expect(round.processedResults).toHaveLength(1);
    expect(round.processedResults[0].normalizedToolCall.id).toBe('tc1');
    expect(round.processedResults[0].result.toolCallId).toBe('tc1');
    expect(round.processedResults[0].result.error).toBe('路径被安全护栏拦截');
  });

  it('SESS-20：决策门控超时/中止/用户取消均写 aborted + 结构化 reason（不再缺 failureKind）', () => {
    expect(TOOL_ACT_SRC).toContain('decision_gate_timeout');
    expect(TOOL_ACT_SRC).toContain('decision_gate_aborted');
    expect(TOOL_ACT_SRC).toContain("reason: 'user_cancelled'");
    // 决策门控分支不得再以无 failureKind 的「用户取消执行」跳过
    expect(TOOL_ACT_SRC).not.toContain(
      "recordSkippedToolCall(roundResults, tc, '用户取消执行');"
    );
  });

  it('跳过调用：未给出依据时不得臆造分类（缺省 = 未分类）', () => {
    const round: ToolRoundResults = { results: [], processedResults: [] };
    recordSkippedToolCall(round, makeCall('tc2', 'bash'), '用户取消执行');

    expect(round.results[0].failureKind).toBeUndefined();
  });

  it('成功路径生产者：优先沿用上游分类，缺省按工具自身失败兜底', () => {
    // P2-3（2026-12-21）：落盘前经 resolvePersistedFailureKind 校验枚举，
    // 非法值有错误时降级 tool_error，无错误时剔除。
    expect(POST_PROCESS_SRC).toContain('resolvePersistedFailureKind(');
    expect(POST_PROCESS_SRC).toContain('Boolean(toolResult.error)');
  });

  it('BashTool：命令未找到（POSIX 工具在 Windows 缺失）⇒ env_unavailable，不停留未分类', () => {
    // 2026-12-01（真机 `session_mx4fjfgf793972603c`）：`sort` / `uniq` 不存在 ⇒ 原为未分类
    // 2026-12-08：命令未找到优先于 expected_nonzero_exit；并新增执行前预检。
    expect(BASH_TOOL_SRC).toContain('isCommandNotFoundError(');
    expect(BASH_TOOL_SRC).toContain('findUnavailablePosixOnCmd(');
    expect(BASH_TOOL_SRC).toContain("failureKind: 'env_unavailable' as const");
  });

  it('BashTool：其余真实执行失败兜底 tool_error（事件层不得空归因）', () => {
    // 2026-12-01（真机 `session_mx4j7x0gb232b2c97b`）
    expect(BASH_TOOL_SRC).toContain("failureKind: 'tool_error' as const");
  });

  it('级联中止跳过的工具标记 aborted（不再空归因）', () => {
    // 2026-12-01（真机 `session_mx4j7x0gb232b2c97b`）：`Skipped: cascade abort triggered`
    const src = readFileSync(
      new URL(
        '../../../packages/query/src/query/ChatManagerTAORAdapter.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain("failureKind: 'aborted'");
  });

  it('权限生产者：DENY / 审批未能提交固定 permission_denied；工作区越界按灰度开关分型', () => {
    const hits =
      (EXEC_SERVICE_SRC + PREFLIGHT_SRC + PERMISSION_GATE_SRC).match(
        /failureKind: 'permission_denied'/g
      ) ?? [];
    // FIX-10（2026-10-27）原有三处；B1（2026-10-30，issue #35）把"工作区越界"改为
    // 随 `FEATURE_WORKSPACE_MULTI_ROOT` 分型 ⇒ 固定 permission_denied 只剩两处。
    // 2026-11-12：新增"用户在该调用上点了拒绝"的终止态（同样固定 permission_denied）⇒ 三处。
    // T3（2026-11-17）：三处随守卫/权限闸门外移到 `toolPreflight.ts` / `permissionGate.ts`，
    // 故按三文件合并计数仍为三处（结构断言意图不变）。
    // 2026-12-05：`UNTRUSTED_ORIGIN`（外部通道会话拒绝副作用工具）补 `permission_denied`
    // —— 此前只返回 blocked/reason，事件层落成无分类失败 ⇒ 第四处。
    // 2026-12-26（Phase 29）：后续新增 sidechat 只读守卫、审批/恢复闭环等结构化拒绝
    // 生产者，更新为当前真实口径：ToolExecutionService 6 + toolPreflight 3 + permissionGate 3。
    expect(hits.length).toBe(12);
    // 开启多根 ⇒ 越界按「是否已提交审批」二分（2026-10-31，台账 §16）：
    //   已提交审批 ⇒ workspace_escape_pending_approval（熔断分型中性，等批准不烧 invalid 预算）
    //   仅被拒     ⇒ workspace_escape（可恢复，不计入 environment_blocked 的 2 轮熔断）
    // T3 stage 6（2026-11-17）：越界分型随严格边界守卫外移到 workspaceBoundaryGuard.ts
    expect(WORKSPACE_GUARD_SRC).toContain(
      "? 'workspace_escape_pending_approval'"
    );
    expect(WORKSPACE_GUARD_SRC).toContain(": 'workspace_escape'");
    expect(WORKSPACE_GUARD_SRC).toContain(": 'permission_denied'");
  });

  it('AgentTool：未完成结果按 terminationReason 归因（aborted / tool_error）', () => {
    // 2026-12-05（真机会话 `session_mx750bpp9ba2bf2918`）：子代理未完成事件
    // failureKind 为空 ⇒ 诊断只能看到 unknown。结构断言锁住映射。
    expect(AGENT_TOOL_SRC).toContain('resolveAgentFailureKind(');
    expect(AGENT_FAILURE_KIND_SRC).toContain("terminationReason === 'aborted'");
    expect(AGENT_FAILURE_KIND_SRC).toContain(": 'tool_error'");
  });

  it('LRO-07：规则拒绝的结构化依据进工具结果（metadata.permissionDeny）', () => {
    // 此前 `decision.context` 在 checkPermissionForTool 归一化时被截断 ⇒ 工具结果 metadata 为 null，
    // 模型/用户只能看到一句 reason。这里钉住"结构化字段必须被搬进 ToolResult.metadata"。
    // T3（2026-11-17）：该映射随权限闸门外移到 `permissionGate.ts`。
    expect(PERMISSION_GATE_SRC).toContain(
      'metadata: { permissionDeny: permissionResult.denyInfo }'
    );
    // P1（2026-11-03）：类型声明已随判定收敛到唯一入口 `authorizeToolCall`
    expect(AUTHORIZE_SRC).toContain('denyInfo?: PermissionDenyInfo');
  });

  it('安全生产者：PathGuard 跳过标 safety_blocked', () => {
    expect(TOOL_LOOP_SRC + TOOL_ACT_SRC).toContain("'safety_blocked'");
  });

  it('BashTool 预处理"禁止"分支：改判失败态并标 safety_blocked（LRO-09 步骤 4）', () => {
    // 触发前提仍是真实存在的（`cd /usr` 在 Windows 语义下产生 `禁止:` 告警；
    // 不要用 `/tmp` —— 它会被改写为 `%TEMP%`，早于"禁止"检测）
    const std = standardizeCommand('cd /usr', { isWindows: true });
    expect(std.warnings.some((w) => w.includes('禁止'))).toBe(true);

    // 分支必须同时给出：失败态 + 结构化分类 + error（会话侧 status 由 error 派生）
    const branch = BASH_TOOL_SRC.slice(
      BASH_TOOL_SRC.indexOf("w.includes('禁止')"),
      BASH_TOOL_SRC.indexOf('command = std.preprocessed')
    );
    expect(branch).toContain('status: ToolExecutionStatus.FAILURE');
    expect(branch).toContain("failureKind: 'safety_blocked'");
    expect(branch).toContain('error: warningMsg');
  });
});
