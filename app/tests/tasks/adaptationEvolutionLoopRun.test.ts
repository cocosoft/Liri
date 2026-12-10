/**
 * 经验演化循环台账（P1-1，2026-12-03）
 *
 * 锁定 `runAdaptationEvolution` 的收尾台账口径：
 * 跳过（样本不足 / 内部异常收敛为 skipped）记 `loop_blocked`，并保留 skipped 原因。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runAdaptationEvolution,
  type EvolutionDeps,
} from '@modules/tasks/evolution/AdaptationEvolutionService';
import {
  setLoopRunStoreForTest,
  type LoopRunInput,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

const records: LoopRunInput[] = [];

function installFakeStore(): void {
  const fake = {
    record: async (input: LoopRunInput) => {
      records.push(input);
    },
  } as unknown as LoopRunStore;
  setLoopRunStoreForTest(fake);
}

function makeDeps(overrides: Partial<EvolutionDeps> = {}): EvolutionDeps {
  return {
    loadReviewSamples: async () => [],
    listSkillCandidates: () => [],
    generate: async () => null,
    readState: () => ({ lastAppliedAt: 0, lastSampleSignature: '' }),
    writeState: () => true,
    writeOverlay: () => null,
    writeSkillSidecar: () => null,
    now: () => 1_000,
    emitEvent: async () => {},
    ...overrides,
  };
}

afterEach(() => {
  records.length = 0;
  setLoopRunStoreForTest(null);
});

describe('runAdaptationEvolution → loop_runs', () => {
  it('样本不足 ⇒ skipped=insufficient-samples，台账记 blocked', async () => {
    installFakeStore();

    const result = await runAdaptationEvolution(makeDeps());
    await Promise.resolve();

    expect(result.skipped).toBe('insufficient-samples');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'adaptation',
      loopKey: 'evolution',
      stopReason: 'loop_blocked',
      // P4：跳过是「未执行完」，不是失败
      terminationReason: 'skipped',
      triggerKind: 'system',
      startedAt: 1_000,
      endedAt: 1_000,
    });
    expect(records[0]!.metadata).toMatchObject({
      skipped: 'insufficient-samples',
      applied: 0,
      sampleCount: 0,
    });
  });

  it('读取样本抛错 ⇒ 内部收敛为 skipped=error，台账仍如实落一行', async () => {
    installFakeStore();

    const result = await runAdaptationEvolution(
      makeDeps({
        loadReviewSamples: async () => {
          throw new Error('db down');
        },
      })
    );
    await Promise.resolve();

    expect(result.skipped).toBe('error');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'adaptation',
      stopReason: 'loop_blocked',
    });
    expect(records[0]!.metadata).toMatchObject({ skipped: 'error' });
  });

  it('影子模式 ⇒ skipped=shadowed，不读样本、台账记 blocked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evolution-shadow-'));
    const shadowFile = join(dir, 'shadow.jsonl');
    process.env.LOOP_SHADOW = 'observe';
    process.env.LOOP_SHADOW_FILE = shadowFile;
    installFakeStore();
    try {
      let loaded = 0;
      const result = await runAdaptationEvolution(
        makeDeps({
          loadReviewSamples: async () => {
            loaded += 1;
            return [];
          },
        })
      );
      await Promise.resolve();

      expect(loaded).toBe(0);
      expect(result.skipped).toBe('shadowed');
      expect(records[0]).toMatchObject({
        loopType: 'adaptation',
        stopReason: 'loop_blocked',
      });
      expect(records[0]!.metadata).toMatchObject({
        skipped: 'shadowed',
        shadowed: true,
      });
      // recordLoopShadow 为 fire-and-forget ⇒ 等落盘
      for (let i = 0; i < 50 && !existsSync(shadowFile); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
      expect(JSON.parse(lines[0]!)).toMatchObject({
        loopType: 'adaptation',
        loopKey: 'evolution',
        triggerKind: 'system',
      });
    } finally {
      delete process.env.LOOP_SHADOW;
      delete process.env.LOOP_SHADOW_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
