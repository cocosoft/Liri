import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { seedKernelFork } from '@modules/session/kernel/SessionFork';
import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';

function digest(events: readonly unknown[], sessionId: string) {
  const messages = deriveSessionSurface(events as never).messages;
  return computeCanonicalSessionDigest({
    sessionId,
    generation: 1,
    lastSeq: events.length,
    eventCount: events.length,
    messages: messages as unknown as Array<{ role: string }>,
  });
}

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

/**
 * Phase P1 自然 fuzzer verifier 台账：
 * 固定种子族 + 时间戳/内容/截断/压缩/fork 变异，记录每次验证结果，全部必须通过。
 */
describe('Phase P1 自然 fuzzer verifier 台账', () => {
  test('固定种子族：合法流/时间戳忽略/内容分歧/截断分歧/压缩合法/fork 合法', async () => {
    const kernelRoot = mkdtempSync(join(tmpdir(), 'fuzzer-ledger-'));
    roots.push(kernelRoot);
    const port = new JsonlSessionPersistence(kernelRoot);
    const ledger: Array<{
      seed: number;
      caseName: string;
      ok: boolean;
      detail: string;
    }> = [];
    for (const seed of [1, 2, 3, 4, 5]) {
      const base = generateLegalSessionEvents({
        seed,
        turns: 5,
        includeCompaction: false,
      });
      const verified = verifyGeneratedSessionEvents(base);
      ledger.push({
        seed,
        caseName: 'legal',
        ok: verified.ok,
        detail: `events=${base.length} violations=${verified.violations.length}`,
      });

      const timestampOnly = JSON.parse(JSON.stringify(base)) as typeof base;
      for (const ev of timestampOnly as unknown as Array<
        Record<string, unknown>
      >) {
        ev.time = Number(ev.time) + 777;
      }
      const same = diffCanonicalSessionDigests(
        digest(base, `fuzz-${seed}`),
        digest(timestampOnly, `fuzz-${seed}`)
      ).equal;
      ledger.push({
        seed,
        caseName: 'timestamp-ignored',
        ok: same,
        detail: `equal=${same}`,
      });

      const mutated = JSON.parse(JSON.stringify(base)) as typeof base;
      const target = mutated.find((e) => e.type === 'assistant/text');
      if (target) {
        (target.data as Record<string, unknown>).content = 'fuzzer mutated';
      }
      const differs = !diffCanonicalSessionDigests(
        digest(base, `fuzz-${seed}`),
        digest(mutated, `fuzz-${seed}`)
      ).equal;
      ledger.push({
        seed,
        caseName: 'content-diff-detected',
        ok: differs,
        detail: `diff=${differs}`,
      });

      const truncated = base.slice(0, Math.max(1, base.length - 2));
      const truncatedDiffers = !diffCanonicalSessionDigests(
        digest(base, `fuzz-${seed}`),
        digest(truncated, `fuzz-${seed}`)
      ).equal;
      ledger.push({
        seed,
        caseName: 'truncation-detected',
        ok: truncatedDiffers,
        detail: `diff=${truncatedDiffers}`,
      });

      const withCompaction = generateLegalSessionEvents({
        seed,
        turns: 3,
        includeCompaction: true,
      });
      const compactionOk = verifyGeneratedSessionEvents(withCompaction).ok;
      ledger.push({
        seed,
        caseName: 'compaction-legal',
        ok: compactionOk,
        detail: `events=${withCompaction.length}`,
      });

      const childId = `fork-child-${seed}`;
      const seeded = await seedKernelFork(port, childId, base);
      let forkOk = seeded.ok && seeded.copied === base.length;
      if (seeded.ok) {
        const reader = await port.openReadOnly(childId);
        const childEvents = [];
        try {
          for await (const event of reader.readAll()) childEvents.push(event);
        } finally {
          await reader.close();
        }
        forkOk = forkOk && verifyGeneratedSessionEvents(childEvents).ok;
      }
      ledger.push({
        seed,
        caseName: 'fork-legal',
        ok: forkOk,
        detail: seeded.ok ? `copied=${seeded.copied}` : (seeded.error ?? ''),
      });
      if (seeded.ok) {
        await port.delete(childId);
      }
    }
    const failures = ledger.filter((entry) => !entry.ok);
    expect(failures).toEqual([]);
    expect(ledger.length).toBe(30);
  });
});
