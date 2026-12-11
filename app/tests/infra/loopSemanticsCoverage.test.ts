/**
 * 循环语义覆盖率（P1-3，2026-12-10）
 *
 * 方案：`dev_docs/20261210/循环语义治理-下一步工作计划.md` §4 P1-3。
 *
 * 为什么要这个测试：facet 表在 infra（不能 import query，包边界 R46/R06-008），
 * 表与 query 的 `TerminationReason` 之间只有字符串契约 ⇒ 必须双向校验：
 * ① 25 个原因逐个查表（缺一个即失败）；
 * ② 表键集合 == 25 个原因（防表腐化 / 拼写漂移）。
 *
 * 编译期还有一层：`ALL_TERMINATION_REASONS` 用 `satisfies` 约束值合法，
 * 并用 `Exclude` 断言没有漏项 —— query 新增原因而本测试不补，`typecheck` 直接失败。
 */
import { describe, expect, it } from 'bun:test';

import type { TerminationReason } from '@modules/query/ReActLoop';
import type { StageChainPhase } from '@modules/tasks/StageOrchestrator';
import {
  LOOP_FACET_BY_LOCAL_REASON,
  LOOP_FACET_BY_STOP_REASON,
  LOOP_FACET_BY_TERMINATION_REASON,
  LOOP_OUTCOMES,
  LOOP_UNCLASSIFIED_STOP_REASON,
  facetForTerminationReason,
} from '@openliri/infra/system/loopFacets';
import {
  LOOP_STOP_REASONS,
  mapTerminationToStopReason,
} from '@openliri/infra/system/loopRuns';

/** query 侧 25 个终止原因（2026-12-11 核对 `ReActLoop.ts` 的 `TerminationReason`） */
const ALL_TERMINATION_REASONS = [
  'completed',
  'error',
  'reasoning_error',
  'no_progress',
  'exploration_fatigue',
  // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：探索预算触顶 / 重读同一资源的强制收敛
  'explore_budget_exhausted',
  'read_reexplore',
  'circuit_breaker',
  'environment_blocked',
  'internal_error',
  'aborted',
  'system_aborted',
  'max_turns',
  'budget_exhausted',
  'verifier_escalate',
  'diminishing_returns',
  'loop_detected',
  'timeout',
  'compaction_failed',
  'awaiting_approval',
  'output_budget_exhausted',
  'todo_unfinished',
  'no_tool_call',
  'io_loop',
  // 2026-12-11：sessions_yield 让出（等待子代理结算后续跑）
  'yielded',
] as const satisfies readonly TerminationReason[];

/** 编译期穷尽断言：query 新增原因但此处未列 ⇒ 类型不成立 */
type MissingTerminationReason = Exclude<
  TerminationReason,
  (typeof ALL_TERMINATION_REASONS)[number]
>;
const terminationReasonsCoverAll: MissingTerminationReason extends never
  ? true
  : ['缺少终止原因', MissingTerminationReason] = true;

describe('25 个 TerminationReason 的 facet 覆盖', () => {
  it('编译期已穷尽：新增原因必须同批补表', () => {
    expect(terminationReasonsCoverAll).toBe(true);
    expect(ALL_TERMINATION_REASONS).toHaveLength(25);
  });

  it('每个原因都有 facet，且桶 / outcome 合法、映射同源', () => {
    for (const reason of ALL_TERMINATION_REASONS) {
      const facet = LOOP_FACET_BY_TERMINATION_REASON[reason];
      expect(facet).toBeDefined();
      expect(LOOP_OUTCOMES).toContain(facet.outcome);
      expect(LOOP_STOP_REASONS).toContain(facet.bucket);
      // 粗桶必须与公开映射函数同源（避免表与 map 各写一套）
      expect(mapTerminationToStopReason(reason)).toBe(facet.bucket);
      expect(facet.unclassified ?? false).toBe(false);
    }
  });

  it('反向校验：表里没有 25 个原因之外的键（防表腐化）', () => {
    expect(Object.keys(LOOP_FACET_BY_TERMINATION_REASON).sort()).toEqual(
      [...ALL_TERMINATION_REASONS].sort()
    );
  });
});

describe('非 ReAct 本地原因（P4）', () => {
  it('阶段相位穷尽：每个 StageChainPhase 都有 facet（含 failed，不再落 unclassified）', () => {
    const PHASES = [
      'running',
      'stage_awaiting_approval',
      'completed',
      'failed',
      'abort',
    ] as const satisfies readonly StageChainPhase[];
    type MissingPhase = Exclude<StageChainPhase, (typeof PHASES)[number]>;
    const phasesCoverAll: MissingPhase extends never ? true : MissingPhase =
      true;
    expect(phasesCoverAll).toBe(true);

    for (const phase of PHASES) {
      const facet = facetForTerminationReason(phase);
      expect(facet.unclassified ?? false).toBe(false);
    }
    // 正常失败必须落 failed，而不是"未分类"
    expect(facetForTerminationReason('failed')).toMatchObject({
      outcome: 'failed',
      bucket: 'loop_error',
      resumable: false,
    });
  });

  it('阶段等审批 ⇒ paused + needsHuman；跳过 / 部分完成 / running ⇒ incomplete + loop_blocked', () => {
    const stage = facetForTerminationReason('stage_awaiting_approval');
    expect(stage.outcome).toBe('paused');
    expect(stage.needsHuman).toBe(true);
    expect(stage.bucket).toBe('loop_blocked');
    // 2026-12-11：三者都是"未完成"而非失败（旧桶 loop_error 会让看板计成失败）
    for (const reason of ['skipped', 'partial', 'running'] as const) {
      const facet = facetForTerminationReason(reason);
      expect(facet.outcome).toBe('incomplete');
      expect(facet.bucket).toBe('loop_blocked');
    }
  });

  it('本地原因不污染 25 键契约表（覆盖率断言仍精确）', () => {
    for (const key of Object.keys(LOOP_FACET_BY_LOCAL_REASON)) {
      expect(ALL_TERMINATION_REASONS).not.toContain(key);
    }
  });
});

describe('粗桶默认 facet', () => {
  it('覆盖全部停止原因，且 bucket 指向自身', () => {
    expect(Object.keys(LOOP_FACET_BY_STOP_REASON).sort()).toEqual(
      [...LOOP_STOP_REASONS].sort()
    );
    for (const reason of LOOP_STOP_REASONS) {
      expect(LOOP_FACET_BY_STOP_REASON[reason].bucket).toBe(reason);
    }
  });
});

describe('未登记原因：显式未分类（不冒充 loop_error）', () => {
  it('未知字符串 / undefined / 空串 ⇒ loop_unclassified + unclassified 标记', () => {
    for (const raw of ['not_a_reason', undefined, '']) {
      const facet = facetForTerminationReason(raw);
      expect(facet.bucket).toBe(LOOP_UNCLASSIFIED_STOP_REASON);
      expect(facet.outcome).toBe('failed');
      expect(facet.unclassified).toBe(true);
      expect(mapTerminationToStopReason(raw)).toBe(
        LOOP_UNCLASSIFIED_STOP_REASON
      );
    }
  });
});

describe('关键语义不再塌陷（P1 的根因修复点）', () => {
  it('审批挂起 / 环境阻塞 / 验证升级 是 paused + needsHuman', () => {
    for (const reason of [
      'awaiting_approval',
      'environment_blocked',
      'verifier_escalate',
    ] as const) {
      const facet = facetForTerminationReason(reason);
      expect(facet.outcome).toBe('paused');
      expect(facet.needsHuman).toBe(true);
      expect(facet.resumable).toBe(true);
    }
  });

  it('任务未收尾是 incomplete，而不是 completed / failed', () => {
    expect(facetForTerminationReason('todo_unfinished').outcome).toBe(
      'incomplete'
    );
    expect(facetForTerminationReason('todo_unfinished').bucket).toBe(
      'loop_blocked'
    );
  });

  it('强制收敛 ⇒ incomplete + loop_converged（不冒充失败 / 轮次耗尽）', () => {
    for (const reason of [
      'exploration_fatigue',
      'explore_budget_exhausted',
      'read_reexplore',
    ] as const) {
      const facet = facetForTerminationReason(reason);
      expect(facet.outcome).toBe('incomplete');
      expect(facet.resumable).toBe(true);
      expect(facet.bucket).toBe('loop_converged');
      expect(mapTerminationToStopReason(reason)).toBe('loop_converged');
    }
  });

  it('yield 让出 ⇒ paused + loop_blocked（不冒充 completed）', () => {
    const facet = facetForTerminationReason('yielded');
    expect(facet.outcome).toBe('paused');
    expect(facet.resumable).toBe(true);
    expect(facet.bucket).toBe('loop_blocked');
    expect(mapTerminationToStopReason('yielded')).toBe('loop_blocked');
  });

  it('迭代 / 预算 / 超时 是 incomplete（可续跑）', () => {
    for (const reason of [
      'max_turns',
      'budget_exhausted',
      'output_budget_exhausted',
      'timeout',
    ] as const) {
      expect(facetForTerminationReason(reason).outcome).toBe('incomplete');
      expect(facetForTerminationReason(reason).resumable).toBe(true);
    }
  });
});
