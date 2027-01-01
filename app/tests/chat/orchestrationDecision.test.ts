// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O1-1：统一编排决策表（纯函数）矩阵回归。
 *
 * 锁定：
 *  1. 七个入口的 decision / reason / source / gate / projectId / idempotencyKey / targetEngine；
 *  2. 门控 on/off（COMPETITIVE_STRATEGY / SELF_VERIFY_PATTERN / PRO_SWARM）与长任务 opt-out/Code Mode/轮次闸；
 *  3. 幂等键透传且函数无副作用（两次调用同输入输出完全一致）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decideOrchestrationRoute } from '@openliri/infra/config/orchestrationDecision';

describe('O1-1 统一编排决策表', () => {
  it('explicit_goal：按 planDriven 选择 pdca_pdl / pdca_stage_chain，并透传 projectId/idempotencyKey', () => {
    const d1 = decideOrchestrationRoute({
      entry: 'explicit_goal',
      text: '/goal start 做登录',
      signals: { explicitGoal: true },
      planDriven: true,
      projectId: 'proj-1',
      idempotencyKey: 'session|u1',
    });
    expect(d1).toMatchObject({
      decision: 'launch_pdca',
      reason: 'explicit-goal',
      source: 'explicit_goal',
      targetEngine: 'pdca_pdl',
      projectId: 'proj-1',
      idempotencyKey: 'session|u1',
    });

    const d2 = decideOrchestrationRoute({
      entry: 'explicit_goal',
      signals: { explicitGoal: true },
      planDriven: false,
    });
    expect(d2.targetEngine).toBe('pdca_stage_chain');
  });

  it('long_task_signal：项目复用透传 projectId；opt-out / Code Mode / 轮次不足均 gated_noop', () => {
    const ok = decideOrchestrationRoute({
      entry: 'long_task_signal',
      signals: { longTask: true },
      codeMode: false,
      userMessageCount: 2,
      autoEscalationEnabled: true,
      projectId: 'proj-existing',
      idempotencyKey: 'session|u1',
      planDriven: true,
    });
    expect(ok).toMatchObject({
      decision: 'launch_pdca',
      reason: 'long-task-signal',
      source: 'long_task_signal',
      targetEngine: 'pdca_pdl',
      projectId: 'proj-existing',
      idempotencyKey: 'session|u1',
    });
    expect(ok.gate).toEqual({
      flag: 'LONG_TASK_AUTO_ESCALATION',
      enabled: true,
    });

    const optOut = decideOrchestrationRoute({
      entry: 'long_task_signal',
      signals: { longTask: true },
      codeMode: false,
      userMessageCount: 2,
      autoEscalationEnabled: false,
    });
    expect(optOut).toMatchObject({
      decision: 'gated_noop',
      reason: 'auto-escalation-disabled',
      targetEngine: 'chat_loop',
    });
    expect(optOut.gate).toEqual({
      flag: 'LONG_TASK_AUTO_ESCALATION',
      enabled: false,
    });

    const codeMode = decideOrchestrationRoute({
      entry: 'long_task_signal',
      signals: { longTask: true },
      codeMode: true,
      userMessageCount: 2,
    });
    expect(codeMode).toMatchObject({
      decision: 'gated_noop',
      reason: 'code-mode',
    });

    const tooFew = decideOrchestrationRoute({
      entry: 'long_task_signal',
      signals: { longTask: true },
      codeMode: false,
      userMessageCount: 1,
    });
    expect(tooFew).toMatchObject({
      decision: 'gated_noop',
      reason: 'insufficient-user-turns',
    });

    const noSignal = decideOrchestrationRoute({
      entry: 'long_task_signal',
      signals: { longTask: false },
      userMessageCount: 2,
    });
    expect(noSignal).toMatchObject({
      decision: 'gated_noop',
      reason: 'not-long-task',
    });
  });

  it('research_intent：COMPETITIVE_STRATEGY 门控 on/off 与装配不可用', () => {
    const off = decideOrchestrationRoute({
      entry: 'research_intent',
      signals: { research: true },
      gates: { COMPETITIVE_STRATEGY: false },
      researchPatternReady: true,
      researchPatternRoute: 'research',
    });
    expect(off).toMatchObject({
      decision: 'gated_noop',
      reason: 'feature-gate-disabled:COMPETITIVE_STRATEGY',
      targetEngine: 'chat_loop',
    });
    expect(off.gate).toEqual({
      flag: 'COMPETITIVE_STRATEGY',
      enabled: false,
    });

    const on = decideOrchestrationRoute({
      entry: 'research_intent',
      signals: { research: true },
      gates: { COMPETITIVE_STRATEGY: true },
      researchPatternReady: true,
      researchPatternRoute: 'research',
      projectId: 'proj-research',
    });
    expect(on).toMatchObject({
      decision: 'launch_research',
      reason: 'research-intent',
      targetEngine: 'research_orchestrator',
      projectId: 'proj-research',
    });
    expect(on.gate?.enabled).toBe(true);

    const unavailable = decideOrchestrationRoute({
      entry: 'research_intent',
      signals: { research: true },
      gates: { COMPETITIVE_STRATEGY: true },
      researchPatternReady: false,
    });
    expect(unavailable).toMatchObject({
      decision: 'gated_noop',
      reason: 'research-pattern-unavailable',
    });
  });

  it('verify_refine：SELF_VERIFY_PATTERN 默认开，可被门控关闭', () => {
    const on = decideOrchestrationRoute({
      entry: 'verify_refine',
      signals: { verifyOrRefine: true },
    });
    expect(on).toMatchObject({
      decision: 'apply_verify_recipe',
      reason: 'verify-refine-intent',
      targetEngine: 'verify_recipe',
    });
    expect(on.gate).toEqual({
      flag: 'SELF_VERIFY_PATTERN',
      enabled: true,
    });

    const off = decideOrchestrationRoute({
      entry: 'verify_refine',
      signals: { verifyOrRefine: true },
      gates: { SELF_VERIFY_PATTERN: false },
    });
    expect(off).toMatchObject({
      decision: 'gated_noop',
      reason: 'feature-gate-disabled:SELF_VERIFY_PATTERN',
      targetEngine: 'chat_loop',
    });
    expect(off.gate?.enabled).toBe(false);
  });

  it('agent_tasks：PRO_SWARM 默认关；开启后升级 swarm；关闭时 fail-closed 无目标引擎', () => {
    const off = decideOrchestrationRoute({
      entry: 'agent_tasks',
      signals: { agentTasks: true },
      gates: { PRO_SWARM: false },
    });
    expect(off).toMatchObject({
      decision: 'gated_noop',
      reason: 'feature-gate-disabled:PRO_SWARM',
      targetEngine: 'none',
    });
    expect(off.gate).toEqual({ flag: 'PRO_SWARM', enabled: false });

    const on = decideOrchestrationRoute({
      entry: 'agent_tasks',
      signals: { agentTasks: true },
      gates: { PRO_SWARM: true },
    });
    expect(on).toMatchObject({
      decision: 'escalate_swarm',
      reason: 'agent-tasks',
      targetEngine: 'swarm',
    });
  });

  it('council_complex / normal_chat', () => {
    const council = decideOrchestrationRoute({
      entry: 'council_complex',
      signals: { complexQuestion: true },
    });
    expect(council).toMatchObject({
      decision: 'trigger_council',
      reason: 'complex-question',
      targetEngine: 'council',
    });

    const normal = decideOrchestrationRoute({
      entry: 'normal_chat',
      text: '今天天气怎么样',
    });
    expect(normal).toMatchObject({
      decision: 'normal_chat',
      reason: 'normal-chat',
      source: 'normal_chat',
      targetEngine: 'chat_loop',
    });

    // 未指定 entry 时按信号推断；显式 goal 优先
    const inferred = decideOrchestrationRoute({
      signals: { explicitGoal: true, longTask: true },
    });
    expect(inferred.source).toBe('explicit_goal');
    expect(inferred.decision).toBe('launch_pdca');
  });

  it('幂等：同输入重复调用输出一致，不产生副作用', () => {
    const input = {
      entry: 'long_task_signal' as const,
      signals: { longTask: true },
      codeMode: false,
      userMessageCount: 3,
      autoEscalationEnabled: true,
      projectId: 'proj-idem',
      idempotencyKey: 'sess-1|u-9',
      planDriven: true,
    };
    const a = decideOrchestrationRoute(input);
    const b = decideOrchestrationRoute(input);
    expect(b).toEqual(a);
    expect(a.idempotencyKey).toBe('sess-1|u-9');
  });

  it('agent_tasks 入口由 AgentTool 真实消费（非仅单测分支）', () => {
    const source = readFileSync(
      join(
        resolve(import.meta.dir, '../../..'),
        'packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts'
      ),
      'utf-8'
    );
    expect(source).toContain('decideOrchestrationRoute');
    expect(source).toContain("entry: 'agent_tasks'");
  });
});
