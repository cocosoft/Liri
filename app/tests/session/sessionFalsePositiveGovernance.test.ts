import { describe, expect, test } from 'bun:test';
import { generateLegalSessionEvents } from '@modules/session/kernel/SessionEventGenerator';
import {
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import { applySessionProjectionOverlay } from '@modules/session/kernel/SessionMessageProjectionOverlay';

function digestFromMessages(
  messages: readonly { role?: unknown; [key: string]: unknown }[],
  sessionId = 'fp-session'
) {
  return computeCanonicalSessionDigest({
    sessionId,
    generation: 1,
    lastSeq: 10,
    eventCount: 5,
    messages: messages as unknown as Array<{ role: string }>,
  });
}

describe('Phase P1 误报治理回归 fixture', () => {
  test('时间戳/UI-only 字段/eventSeq 变化不产生 canonical 分歧', () => {
    const base = generateLegalSessionEvents({
      seed: 7,
      turns: 3,
      includeCompaction: false,
    });
    const same = JSON.parse(JSON.stringify(base)) as typeof base;
    for (const ev of same as unknown as Array<Record<string, unknown>>) {
      ev.time = Number(ev.time) + 9999;
      ev.seq = Number(ev.seq) + 100;
      ev.uiOnly = { expanded: true };
      const data = ev.data as Record<string, unknown> | undefined;
      if (data) {
        data.timestamp = 123456;
        data.uiState = 'collapsed';
      }
    }
    const d1 = deriveSessionSurface(base).messages;
    const d2 = deriveSessionSurface(same as typeof base).messages;
    expect(
      diffCanonicalSessionDigests(
        digestFromMessages(d1 as never),
        digestFromMessages(d2 as never)
      ).equal
    ).toBe(true);
  });

  test('正文变化产生分歧；overlay 删除/编辑作为展示层变化可重放', () => {
    const events = generateLegalSessionEvents({
      seed: 9,
      turns: 2,
      includeCompaction: false,
    });
    const baseMessages = deriveSessionSurface(events)
      .messages as unknown as Array<{
      role?: unknown;
      content?: unknown;
      id: string;
      lastEventSeq?: number;
      [key: string]: unknown;
    }>;
    const full = digestFromMessages(baseMessages as never);
    const changed = baseMessages.map((m, i) =>
      i === baseMessages.length - 1
        ? { ...m, content: 'changed content for false-positive check' }
        : m
    );
    const diff = diffCanonicalSessionDigests(
      full,
      digestFromMessages(changed as never)
    );
    expect(diff.equal).toBe(false);
    expect(diff.firstDivergence?.kind).toBe('content-mismatch');

    // overlay 展示投影同输入可重复得到同 digest（不是事实源分叉）
    const target = baseMessages.find((m) => typeof m.lastEventSeq === 'number');
    const seq = target?.lastEventSeq ?? 1;
    const overlay = {
      deletedMessageRanges: [{ startSeq: seq, endSeq: seq }],
    };
    const baseForOverlay = baseMessages as unknown as Array<{
      id: string;
      lastEventSeq?: number;
    }>;
    const hiddenA = applySessionProjectionOverlay(
      baseForOverlay,
      overlay
    ) as unknown as Array<{ role?: unknown; [key: string]: unknown }>;
    const hiddenB = applySessionProjectionOverlay(
      baseForOverlay,
      overlay
    ) as unknown as Array<{ role?: unknown; [key: string]: unknown }>;
    expect(
      diffCanonicalSessionDigests(
        digestFromMessages(hiddenA),
        digestFromMessages(hiddenB)
      ).equal
    ).toBe(true);
    expect(hiddenA.length).toBeLessThan(baseMessages.length);
  });
});
