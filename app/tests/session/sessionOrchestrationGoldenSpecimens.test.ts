// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O0-4（#2934 / #2935 / #2930 / #2928）：编排验收 golden specimens（复用 XLA 会话正确性资产）。
 *
 * 覆盖：
 *  1. 项目会话长任务决策轨迹验收：合成单一 pdca_workflow 快照 fixture（复用既有 projectId），
 *     经 SessionEventGenerator 校验 + canonical digest/baseline + Kernel replay 只读校验
 *     （实际 auto-escalation/项目复用行为由 `tests/chat/pdcaLaunchTurnDedupe.test.ts` 驱动验证）；
 *  2. agent 超时：预算同源（外层 = 引擎 + 余量）、部分进度回传、abort 生效、归因可区分；
 *  3. Swarm：DISPATCH / AGENT_STATUS / COMPLETE 按 swarmSessionId 配对，status 不参与起止配对；
 *  4. Council 流式触发（#2928）：流式 finalize 触发一次辩论并追加提示，不重复触发。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { evaluateCanonicalBaselines } from '@modules/session/kernel/SessionCanonicalBaseline';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { replayKernelSessionTrace } from '@modules/session/kernel/SessionTraceReplay';
import { OrchestrationEventPairer } from '@openliri/kernel/events/orchestrationPairing';
import { OrchestrationEventType } from '@openliri/kernel/orchestrationEvents';
import {
  resolveAgentToolTimeoutMs,
  resolveEffectiveToolTimeoutMs,
} from '@openliri/infra/config/shellTimeoutPolicy';
import { withToolTimeout } from '../../src/chat/services/ToolTimeoutWrapper.js';
import { ChatStreamFinalize } from '../../src/chat/manager/streamFinalize.js';
import type { StreamFinalizeDeps } from '../../src/chat/manager/streamFinalize.js';
import { shouldTriggerCouncilForSession } from '../../src/chat/manager/orchestratorHost.js';
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function appendOrchestrationEvents(
  events: ReadonlyArray<Record<string, unknown>>,
  additions: Array<{ type: string; data: Record<string, unknown> }>
): Array<Record<string, unknown>> {
  const last = events[events.length - 1] ?? {};
  let seq = Number(last.seq ?? 0);
  let time = Number(last.time ?? 1700000000000);
  const sessionId = String(last.sessionId ?? 'sess-gen');
  return [
    ...events,
    ...additions.map((add) => {
      seq += 1;
      time += 5;
      return {
        type: add.type,
        seq,
        time,
        sessionId,
        schemaVersion: 1,
        data: add.data,
      };
    }),
  ];
}

describe('O0-4 编排 golden specimens（XLA 资产）', () => {
  it('项目会话长任务决策轨迹 fixture（单一 pdca_workflow 快照 + 复用 projectId）+ canonical replay 一致', async () => {
    const seed = 2934;
    const base = generateLegalSessionEvents({
      seed,
      turns: 3,
      includeCompaction: false,
    }) as unknown as Array<Record<string, unknown>>;
    const sessionId = String(base[0]!.sessionId);
    const events = appendOrchestrationEvents(base, [
      {
        type: 'pattern/decision',
        data: {
          site: 'research_dispatch',
          selected: null,
          applied: false,
        },
      },
      {
        type: 'assistant/pdca_workflow',
        data: {
          decision: 'pdl',
          stage: 'plan',
          status: 'started',
          message: '长任务自动升级（复用既有项目）',
          projectId: 'proj_existing_2934',
          reasons: ['long-task', 'project-reuse'],
        },
      },
    ]);

    expect(
      verifyGeneratedSessionEvents(events as never).ok
    ).toBe(true);
    const workflowEvents = events.filter(
      (e) => e.type === 'assistant/pdca_workflow'
    );
    expect(workflowEvents).toHaveLength(1);
    expect(
      (workflowEvents[0]!.data as { projectId?: string }).projectId
    ).toBe('proj_existing_2934');

    const surface = deriveSessionSurface(events as never);
    const lastSeq = Number(events[events.length - 1]!.seq);
    const digest = computeCanonicalSessionDigest({
      sessionId,
      generation: 1,
      lastSeq,
      eventCount: events.length,
      messages: surface.messages as unknown as Array<{ role: string }>,
    });

    const root = mkdtempSync(join(tmpdir(), 'orch-golden-'));
    roots.push(root);
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite(sessionId);
    for (const ev of events) {
      await writer.append({
        type: String(ev.type),
        time: Number(ev.time),
        data: ev.data as Record<string, unknown>,
        schemaVersion: 1,
      } as never);
    }
    await writer.close();

    const replay = await replayKernelSessionTrace({
      port,
      sessionId,
    });
    expect(replay.ok).toBe(true);
    expect(replay.readOnly).toBe(true);
    expect(replay.eventCount).toBe(events.length);
    expect(replay.issues).toEqual([]);
    expect(diffCanonicalSessionDigests(replay.coldDigest, digest).equal).toBe(
      true
    );
    const baselineSummary = evaluateCanonicalBaselines([
      {
        name: 'orchestration-golden-kernel-vs-surface',
        kind: 'kernel-vs-reference',
        left: replay.coldDigest,
        right: digest,
      },
    ]);
    expect(baselineSummary.passedBaseline).toBe(
      'orchestration-golden-kernel-vs-surface'
    );
  });

  it('agent 超时：预算同源（外层晚于引擎）、部分进度回传、abort 生效、归因可区分', async () => {
    const engineBudget = resolveAgentToolTimeoutMs();
    const wrapperBudget =
      resolveEffectiveToolTimeoutMs('agent', {}) ?? 0;
    expect(wrapperBudget).toBeGreaterThan(engineBudget);

    let aborted = false;
    let sawSignal = false;
    let progressReads = 0;
    const result = await withToolTimeout(
      (signal?: AbortSignal) =>
        new Promise(() => {
          sawSignal = Boolean(signal);
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
            },
            { once: true }
          );
        }),
      { id: 'agent-timeout-golden', name: 'agent', arguments: {} },
      30,
      () => {
        progressReads += 1;
        return { output: '【部分】已完成 1 轮', eventCount: 1 };
      }
    );
    expect(sawSignal).toBe(true);
    expect(progressReads).toBe(1);
    expect(aborted).toBe(true);
    expect(result.result).toBe('【部分】已完成 1 轮');
    expect(result.metadata?.partial).toBe(true);
    expect(result.metadata?.timeoutSource).toBe('agent_tool_wrapper');
    expect(result.error).toContain('timeoutSource=agent_tool_wrapper');
  });

  it('Swarm：dispatch/status/complete 按 swarmSessionId 配对，status 事件不参与起止配对', () => {
    const pairer = new OrchestrationEventPairer();
    const D = OrchestrationEventType.SWARM_DISPATCH;
    const S = OrchestrationEventType.SWARM_AGENT_STATUS;
    const C = OrchestrationEventType.SWARM_COMPLETE;

    expect(pairer.push(D, { swarmSessionId: 'A' }, 100)).toBeNull();
    expect(
      pairer.push(S, { swarmSessionId: 'A', agentId: 't1' }, 110)
    ).toBeNull();
    expect(pairer.push(D, { swarmSessionId: 'B' }, 120)).toBeNull();
    expect(pairer.push(C, { swarmSessionId: 'B' }, 150)).toEqual({
      startEvent: D,
      latencyMs: 30,
    });
    expect(
      pairer.push(S, { swarmSessionId: 'A', agentId: 't1', status: 'completed' }, 180)
    ).toBeNull();
    expect(pairer.push(C, { swarmSessionId: 'A' }, 200)).toEqual({
      startEvent: D,
      latencyMs: 100,
    });
  });

  it('Council 流式触发（#2928）：复杂关键词在 finalize 触发一次并追加提示', async () => {
    const triggered: Array<{ sessionId: string; content: string }> = [];
    const deps = {
      emitMessageProjection: async () => {},
      getStreamMaxTurn: async () => 0,
      getToolRound: () => 0,
      hasTurnEnded: () => true,
      appendStreamEvent: async () => ({}),
      endStreamSession: () => {},
      finishSessionMachine: () => {},
      pauseSessionMachine: () => {},
      syncStateForMessage: () => {},
      sessionAbortControllers: new Map(),
      sessionExecutionIds: new Map(),
      persistTurnSummary: () => {},
      accumulateSessionMemory: () => {},
      recentUserText: () => '请做架构设计的风险评估',
      shouldUseCodeMode: () => false,
      escalateToPdcaViaBareSession: async () => {},
      autoCreateProject: async () => null,
      maybeLaunchPdca: () => {},
      isTelemetryEnabled: () => false,
      summarizeSession: () => {},
      flushPendingPersists: async () => {},
      foldMessageProjection: async () => {},
      persistSessionMetadata: async () => {},
      incToolRound: () => {},
      shouldTriggerCouncil: shouldTriggerCouncilForSession,
      triggerCouncilDebateAsync: (session: ChatSession, content: string) => {
        triggered.push({ sessionId: session.id, content });
      },
    } as unknown as StreamFinalizeDeps;
    const spanStub = {
      setStatus: () => {},
      end: () => {},
      setAttribute: () => {},
      setAttributes: () => {},
      addEvent: () => {},
      recordException: () => {},
      updateName: () => {},
      isRecording: () => false,
      spanContext: () => ({ traceId: '', spanId: '', traceFlags: 0 }),
    } as never;
    const session = {
      id: 'sess-council-stream',
      metadata: {},
      messages: [{ id: 'u1', role: 'user', content: '请做架构设计的风险评估' }],
    } as unknown as ChatSession;
    const assistant = {
      id: 'a-council-1',
      role: 'assistant',
      content: '架构设计风险评估结果',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Message;

    const finalize = new ChatStreamFinalize(deps);
    const out = await finalize.finalize(
      session,
      '架构设计风险评估结果',
      '架构设计风险评估结果',
      assistant,
      null,
      new AbortController(),
      spanStub
    );
    expect(triggered).toHaveLength(1);
    expect(triggered[0]!.sessionId).toBe('sess-council-stream');
    expect(String(out.content)).toContain('理事会正在讨论');
    expect(
      (out.metadata as { councilDebateTriggered?: unknown } | undefined)
        ?.councilDebateTriggered
    ).toBe(true);

    // 同一助手消息再次 finalize ⇒ 幂等，不重复触发
    await finalize.finalize(
      session,
      '架构设计风险评估结果',
      '架构设计风险评估结果',
      out,
      null,
      new AbortController(),
      spanStub
    );
    expect(triggered).toHaveLength(1);
  });
});
