import { describe, expect, it } from 'bun:test';
import { summarizeRouteDecisions } from '../../../src/tasks/evolution/routeDecisionStats';
import type { LiriEvent } from '@modules/session/types/events';

function decisionEvent(
  seq: number,
  data: {
    mode: 'plan_driven' | 'code_mode' | 'standard';
    taskCategory:
      | 'coding'
      | 'research'
      | 'agent'
      | 'general'
      | 'explore'
      | 'plan'
      | 'verification'
      | 'translation';
    modelTaskType: 'chat' | 'coding' | 'agent';
    reasons: string[];
  }
): LiriEvent {
  return {
    type: 'route/decision',
    schemaVersion: 1,
    seq,
    time: 1000 + seq,
    sessionId: 's',
    data: {
      messagePreview: 'msg',
      mode: data.mode,
      reasons: data.reasons,
      taskCategory: data.taskCategory,
      modelTaskType: data.modelTaskType,
      complexity: 'simple',
      dangerousTool: false,
      planDrivenEligible: data.mode === 'plan_driven',
      codeModeEnabled: data.mode === 'code_mode',
      codeModeHit: data.mode === 'code_mode',
      codeModeTrafficPercent: 0,
      codeModeHash: 0,
      decidedAt: 1000 + seq,
    },
  } as LiriEvent;
}

describe('summarizeRouteDecisions（#1619 路由遥测基线）', () => {
  it('按事件条数统计 mode/category/modelTaskType/reasons 与会话去重', () => {
    const summary = summarizeRouteDecisions([
      {
        sessionId: 's1',
        events: [
          decisionEvent(1, {
            mode: 'plan_driven',
            taskCategory: 'agent',
            modelTaskType: 'agent',
            reasons: ['fast_path_eligible', 'task_preset:agent'],
          }),
          decisionEvent(2, {
            mode: 'standard',
            taskCategory: 'general',
            modelTaskType: 'chat',
            reasons: ['fast_path_ineligible'],
          }),
        ],
      },
      {
        sessionId: 's2',
        events: [
          decisionEvent(3, {
            mode: 'code_mode',
            taskCategory: 'coding',
            modelTaskType: 'coding',
            reasons: ['code_mode_enabled', 'task_preset:coding'],
          }),
        ],
      },
      { sessionId: 's3', events: [] },
    ]);
    expect(summary.sessionsScanned).toBe(3);
    expect(summary.sessionsWithDecision).toBe(2);
    expect(summary.events).toBe(3);
    expect(summary.byMode).toEqual({
      plan_driven: 1,
      code_mode: 1,
      standard: 1,
    });
    expect(summary.byTaskCategory).toEqual({
      coding: 1,
      research: 0,
      agent: 1,
      general: 1,
      explore: 0,
      plan: 0,
      verification: 0,
      translation: 0,
    });
    expect(summary.byModelTaskType).toEqual({ chat: 1, coding: 1, agent: 1 });
    expect(summary.byReason['fast_path_eligible']).toBe(1);
    expect(summary.byReason['task_preset:agent']).toBe(1);
    expect(summary.byReason['code_mode_enabled']).toBe(1);
  });

  it('空输入返回全零结构', () => {
    expect(summarizeRouteDecisions([])).toEqual({
      sessionsScanned: 0,
      events: 0,
      sessionsWithDecision: 0,
      byMode: { plan_driven: 0, code_mode: 0, standard: 0 },
      byTaskCategory: {
        coding: 0,
        research: 0,
        agent: 0,
        general: 0,
        explore: 0,
        plan: 0,
        verification: 0,
        translation: 0,
      },
      byModelTaskType: { chat: 0, coding: 0, agent: 0 },
      byReason: {},
    });
  });
});
