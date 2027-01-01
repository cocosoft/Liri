import { describe, expect, test } from 'bun:test';
import {
  generateLegalSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';

function digestOf(messages: readonly unknown[], sessionId: string) {
  return computeCanonicalSessionDigest({
    sessionId,
    generation: 1,
    lastSeq: 1000,
    eventCount: 100,
    messages: messages as unknown as Array<{ role: string }>,
  });
}

describe('Phase P2 分页首屏 + loadOlder 合并后 canonical digest 与冷加载一致', () => {
  test('首屏/更早页合并（正序）与一次性冷派生 digest 完全一致', () => {
    const sessionId = 'pagination-canonical';
    const events = generateLegalSessionEvents({
      seed: 21,
      turns: 12,
      includeCompaction: false,
    });
    const coldMessages = deriveSessionSurface(events).messages;
    expect(coldMessages.length).toBeGreaterThan(8);
    const coldDigest = digestOf(coldMessages, sessionId);

    // 模拟服务端首屏取最近 4 条、loadOlder 每次向前补 4 条，最终按序合并
    const pages: Array<typeof coldMessages> = [];
    let end = coldMessages.length;
    while (end > 0) {
      const start = Math.max(0, end - 4);
      pages.push(coldMessages.slice(start, end));
      end = start;
    }
    // 首屏 = pages[0]；loadOlder 依次返回 pages[1], pages[2] ...
    const merged = [...pages.slice(1).reverse().flat(), ...pages[0]!];
    expect(merged).toEqual([...coldMessages]);
    const mergedDigest = digestOf(merged, sessionId);
    expect(diffCanonicalSessionDigests(coldDigest, mergedDigest).equal).toBe(
      true
    );
  });

  test('分页边界漏页/重页会产生 canonical 分歧（防止静默错序）', () => {
    const sessionId = 'pagination-canonical-negative';
    const events = generateLegalSessionEvents({
      seed: 22,
      turns: 8,
      includeCompaction: false,
    });
    const coldMessages = deriveSessionSurface(events).messages;
    const coldDigest = digestOf(coldMessages, sessionId);
    const dropped = coldMessages.slice(1);
    const duplicated = [coldMessages[0]!, ...coldMessages];
    expect(
      diffCanonicalSessionDigests(coldDigest, digestOf(dropped, sessionId))
        .equal
    ).toBe(false);
    expect(
      diffCanonicalSessionDigests(coldDigest, digestOf(duplicated, sessionId))
        .equal
    ).toBe(false);
  });
});
