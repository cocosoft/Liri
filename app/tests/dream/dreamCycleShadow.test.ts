/**
 * Dream 影子模式（P3-3，2026-12-03）
 *
 * 锁定：自动触发（idle / cron）在 `LOOP_SHADOW=observe` 下返回 `skipped` 周期，
 * 不跑五阶段、不调模型；只写影子台账与循环台账。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UnifiedDreamCycle } from '@modules/dream/UnifiedDreamCycle';
import {
  setLoopRunStoreForTest,
  type LoopRunInput,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

const dir = mkdtempSync(join(tmpdir(), 'dream-shadow-'));
const shadowFile = join(dir, 'shadow.jsonl');
const prevMode = process.env.LOOP_SHADOW;
const prevFile = process.env.LOOP_SHADOW_FILE;
const records: LoopRunInput[] = [];

afterAll(() => {
  setLoopRunStoreForTest(null);
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  if (prevFile === undefined) delete process.env.LOOP_SHADOW_FILE;
  else process.env.LOOP_SHADOW_FILE = prevFile;
  rmSync(dir, { recursive: true, force: true });
});

describe('Dream 影子模式（P3-3）', () => {
  it('自动触发只记录不执行，返回 skipped 周期', async () => {
    process.env.LOOP_SHADOW = 'observe';
    process.env.LOOP_SHADOW_FILE = shadowFile;
    setLoopRunStoreForTest({
      record: async (input: LoopRunInput) => {
        records.push(input);
      },
    } as unknown as LoopRunStore);

    const cycle = new UnifiedDreamCycle({} as never);
    const record = await cycle.execute('idle');

    expect(record.status).toBe('skipped');
    expect(record.triggerSource).toBe('idle');
    expect(cycle.isRunning).toBe(false);

    await Promise.resolve();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'dream',
      stopReason: 'loop_blocked',
      triggerKind: 'system',
    });
    expect(records[0]!.metadata).toMatchObject({ status: 'skipped' });

    const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      loopType: 'dream',
      triggerKind: 'system',
      detail: { source: 'idle' },
    });
  });
});
