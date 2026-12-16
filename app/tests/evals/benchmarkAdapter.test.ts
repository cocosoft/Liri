// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 外部基准适配层契约回归（2026-12-16）：
 * manifest 校验、SHA-256 / 条数 / 路径 fail-closed、适配器输出 source 一致性。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  BENCHMARK_MANIFEST_SCHEMA_VERSION,
  makeBenchmarkSource,
  type BenchmarkAdapter,
  type BenchmarkSourceContext,
} from '@modules/evals/benchmarks/contract';
import {
  loadBenchmarkTasks,
  validateBenchmarkManifest,
} from '@modules/evals/benchmarks/manifest';
import type { EvalTask } from '@modules/evals/types';

interface FakeRecord {
  id: string;
  question: string;
  answer: string;
}

const fakeAdapter: BenchmarkAdapter<FakeRecord> = {
  id: 'fake-bench-v1',
  displayName: 'Fake Benchmark',
  toTasks(records, source) {
    return records.map((r) => ({
      id: `${source.benchmark}:${r.id}`,
      name: r.question,
      level: 'L1' as const,
      assertionPolarity: 'positive' as const,
      prompt: () => r.question,
      source: makeBenchmarkSource(source, r.id),
      assert: async ({ finalText }) => ({
        pass: finalText.trim() === r.answer,
      }),
    }));
  },
};

function makeManifest(records: FakeRecord[]): {
  manifest: Record<string, unknown>;
  recordsText: string;
} {
  const recordsText = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const sha256 = createHash('sha256').update(recordsText).digest('hex');
  return {
    recordsText,
    manifest: {
      schemaVersion: BENCHMARK_MANIFEST_SCHEMA_VERSION,
      benchmark: 'fake-bench-v1',
      version: 'v1.0',
      split: 'test',
      license: 'MIT',
      sourceUrl: 'https://example.invalid/fake-bench',
      revision: 'abc123',
      recordsFile: 'records.jsonl',
      sha256,
      recordCount: records.length,
      scoringStandard: 'exact_match',
      adapter: 'fake-bench-v1',
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeFixture(
  records: FakeRecord[],
  overrides: Record<string, unknown> = {}
): { dir: string; manifestPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'eval-benchmark-'));
  tempDirs.push(dir);
  const { manifest, recordsText } = makeManifest(records);
  writeFileSync(join(dir, 'records.jsonl'), recordsText, 'utf-8');
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({ ...manifest, ...overrides }, null, 2),
    'utf-8'
  );
  return { dir, manifestPath: join(dir, 'manifest.json') };
}

describe('validateBenchmarkManifest', () => {
  it('合法 manifest ⇒ ok', () => {
    const { manifest } = makeManifest([]);
    const result = validateBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
  });

  it('非对象 / 字段缺失 / 非法 sha / 越界 recordsFile 全部拒绝并给出错误', () => {
    const badShape = validateBenchmarkManifest(null);
    expect(badShape.ok).toBe(false);

    const { manifest } = makeManifest([]);
    const invalid = validateBenchmarkManifest({
      ...manifest,
      benchmark: '  ',
      sha256: 'not-a-sha',
      recordCount: -1,
      recordsFile: '../evil.jsonl',
      schemaVersion: 999,
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.length).toBeGreaterThanOrEqual(5);
      expect(invalid.errors.some((e) => e.includes('benchmark'))).toBe(true);
      expect(invalid.errors.some((e) => e.includes('sha256'))).toBe(true);
      expect(invalid.errors.some((e) => e.includes('recordsFile'))).toBe(true);
    }
  });
});

describe('loadBenchmarkTasks', () => {
  it('校验通过 ⇒ 由适配器产出带 source 元数据的 EvalTask', async () => {
    const { manifestPath, dir } = writeFixture([
      { id: '1', question: 'q1', answer: 'a1' },
      { id: '2', question: 'q2', answer: 'a2' },
    ]);
    const loaded = await loadBenchmarkTasks({
      manifestPath,
      adapter: fakeAdapter,
    });
    expect(loaded.tasks).toHaveLength(2);
    expect(loaded.recordsPath).toBe(join(dir, 'records.jsonl'));
    expect(loaded.tasks[0].source).toEqual({
      benchmark: 'fake-bench-v1',
      version: 'v1.0',
      split: 'test',
      instanceId: '1',
      license: 'MIT',
      sourceUrl: 'https://example.invalid/fake-bench',
      revision: 'abc123',
      scoringStandard: 'exact_match',
    });
    const ctx = {
      workspace: '/w',
      home: '/h',
      dataDir: '/d',
      finalText: 'a1',
      toolCalls: [],
      sessionId: 's',
      model: 'm',
    };
    expect((await loaded.tasks[0].assert(ctx)).pass).toBe(true);
  });

  it('SHA-256 不匹配 ⇒ fail-closed', async () => {
    const { manifestPath } = writeFixture(
      [{ id: '1', question: 'q', answer: 'a' }],
      { sha256: '0'.repeat(64) }
    );
    await expect(
      loadBenchmarkTasks({ manifestPath, adapter: fakeAdapter })
    ).rejects.toThrow('SHA-256');
  });

  it('记录条数不匹配 / 适配器不匹配 / 行 JSON 损坏 ⇒ fail-closed', async () => {
    const { manifestPath } = writeFixture(
      [{ id: '1', question: 'q', answer: 'a' }],
      { recordCount: 2 }
    );
    await expect(
      loadBenchmarkTasks({ manifestPath, adapter: fakeAdapter })
    ).rejects.toThrow('记录条数');

    const mismatch = writeFixture([{ id: '1', question: 'q', answer: 'a' }]);
    await expect(
      loadBenchmarkTasks({
        manifestPath: mismatch.manifestPath,
        adapter: { ...fakeAdapter, id: 'other' },
      })
    ).rejects.toThrow('适配器不匹配');

    const dir = mkdtempSync(join(tmpdir(), 'eval-benchmark-bad-'));
    tempDirs.push(dir);
    const badText = '{not-json}\n';
    const sha = createHash('sha256').update(badText).digest('hex');
    writeFileSync(join(dir, 'records.jsonl'), badText, 'utf-8');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        ...makeManifest([]).manifest,
        sha256: sha,
        recordCount: 1,
      }),
      'utf-8'
    );
    await expect(
      loadBenchmarkTasks({
        manifestPath: join(dir, 'manifest.json'),
        adapter: fakeAdapter,
      })
    ).rejects.toThrow('JSON 解析失败');
  });

  it('适配器漏 source / source 与 manifest 不一致 / 重复 id ⇒ fail-closed', async () => {
    const { manifestPath } = writeFixture([
      { id: '1', question: 'q', answer: 'a' },
    ]);

    const missingSource: BenchmarkAdapter<FakeRecord> = {
      ...fakeAdapter,
      toTasks(records) {
        return records.map((r) => ({
          ...fakeAdapter.toTasks([r], {
            benchmark: 'x',
            version: '1',
            split: 's',
            license: 'MIT',
            scoringStandard: 'x',
          })[0],
        }));
      },
    };
    // 上面会带上错误 benchmark 的 source；先验证「与 manifest 不一致」
    await expect(
      loadBenchmarkTasks({ manifestPath, adapter: missingSource })
    ).rejects.toThrow('source 与 manifest 不一致');

    const noSource: BenchmarkAdapter<FakeRecord> = {
      ...fakeAdapter,
      toTasks(records) {
        return records.map((r) => {
          const t = fakeAdapter.toTasks([r], {
            benchmark: 'fake-bench-v1',
            version: 'v1.0',
            split: 'test',
            license: 'MIT',
            scoringStandard: 'exact_match',
          })[0];
          return { ...t, source: undefined } as unknown as EvalTask;
        });
      },
    };
    await expect(
      loadBenchmarkTasks({ manifestPath, adapter: noSource })
    ).rejects.toThrow('缺少 source');

    const duplicate: BenchmarkAdapter<FakeRecord> = {
      ...fakeAdapter,
      toTasks(_records, source) {
        const t = fakeAdapter.toTasks(
          [{ id: '1', question: 'q', answer: 'a' }],
          source
        )[0];
        return [t, t];
      },
    };
    const multi = writeFixture([
      { id: '1', question: 'q', answer: 'a' },
      { id: '2', question: 'q2', answer: 'a2' },
    ]);
    await expect(
      loadBenchmarkTasks({
        manifestPath: multi.manifestPath,
        adapter: duplicate,
      })
    ).rejects.toThrow('重复任务 id');

    // helper 类型守卫：确保 source 上下文可构造（防止仅测试未使用该导入）
    const ctx: BenchmarkSourceContext = {
      benchmark: 'b',
      version: 'v',
      split: 's',
      license: 'MIT',
      scoringStandard: 'exact_match',
    };
    expect(makeBenchmarkSource(ctx, 'i').instanceId).toBe('i');
  });
});
