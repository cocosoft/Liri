import { describe, expect, test } from 'bun:test';
import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  bisectFirstDivergentMessageIndex,
  computeCanonicalSessionDigest,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { diagnoseFirstDivergentTurn } from '@modules/session/kernel/SessionRunFailureDiagnosis';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';

describe('Phase D tool-dense golden specimen（合成脱敏版 session_my4y...）', () => {
  test('多轮工具/审批/压缩/标题工作区标本：契约合法、digest 可重放、定位可用且有界耗时', () => {
    const options = {
      seed: 20270101,
      turns: 30,
      includeApproval: true,
      includeCompaction: false,
      includeTitleRename: true,
      includeWorkspaceMeta: true,
    } as const;
    const started = performance.now();
    const events = generateLegalSessionEvents(options);
    const eventsAgain = generateLegalSessionEvents(options);
    expect(events.length).toBeGreaterThan(200);
    expect(verifyGeneratedSessionEvents(events)).toEqual({
      ok: true,
      violations: [],
    });
    // 同种子可重放（golden fixture 确定性）
    expect(JSON.stringify(events)).toBe(JSON.stringify(eventsAgain));
    expect(events.some((e) => e.type === 'session/suspension')).toBe(true);
    expect(events.some((e) => e.type === 'session/title')).toBe(true);
    const compactionEvents = generateLegalSessionEvents({
      ...options,
      includeCompaction: true,
    });
    expect(verifyGeneratedSessionEvents(compactionEvents).ok).toBe(true);
    expect(compactionEvents.some((e) => e.type === 'context/compaction')).toBe(
      true
    );

    const messages = deriveSessionSurface(events).messages;
    expect(messages.length).toBeGreaterThan(20);
    const digestA = computeCanonicalSessionDigest({
      sessionId: 'golden-specimen',
      generation: 1,
      lastSeq: events[events.length - 1]!.seq,
      eventCount: events.length,
      messages: messages as unknown as Array<{ role: string }>,
    });
    const digestB = computeCanonicalSessionDigest({
      sessionId: 'golden-specimen',
      generation: 1,
      lastSeq: events[events.length - 1]!.seq,
      eventCount: events.length,
      messages: deriveSessionSurface(eventsAgain).messages as unknown as Array<{
        role: string;
      }>,
    });
    expect(digestA.digest).toBe(digestB.digest);
    expect(
      bisectFirstDivergentMessageIndex(digestA.messages, digestB.messages).index
    ).toBe(-1);

    const okDiag = diagnoseFirstDivergentTurn(
      'golden-specimen',
      events as unknown as Array<{
        type: string;
        seq: number;
        data?: Record<string, unknown>;
      }>
    );
    expect(okDiag.failed).toBe(false);

    const failEvents = generateLegalSessionEvents({
      ...options,
      includeApproval: false,
      includeToolFailure: true,
      includeInterrupt: true,
    });
    const failDiag = diagnoseFirstDivergentTurn(
      'golden-specimen-fail',
      failEvents as unknown as Array<{
        type: string;
        seq: number;
        data?: Record<string, unknown>;
      }>
    );
    expect(failDiag.failed).toBe(true);
    expect(failDiag.firstDivergentTurn).toBe(30);
    expect(failDiag.evidence?.kind).toBe('tool-error');
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(5000);
  });
});
