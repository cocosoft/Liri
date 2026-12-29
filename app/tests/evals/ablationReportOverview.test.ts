/**
 * 消融评测报告只读聚合（GET /v1/evals/ablation 的数据层）回归。
 *
 * 锁定：
 *  - 目录不存在 ⇒ 空集合（不抛错、不伪造数据）；
 *  - 只收录带 `ablation.schema=liri-eval-ablation/v1` 的单次报告；
 *  - 只收录 `schema=liri-eval-ablation-matrix/v1` 的矩阵报告；
 *  - 普通评测报告 / 损坏 JSON / 错 schema 被跳过且不使整体失败；
 *  - 子目录（如 ablation-runs/）被递归扫描；输出路径为 POSIX 相对路径；
 *  - 按 mtime 倒序。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectAblationEvalOverview } from '../../src/infrastructure/http/handlers/evals-report-handlers.js';

function ablationBlock(
  variantId = 'prompt=lean;surface=standard;context=threshold;tier=frontier'
): Record<string, unknown> {
  return {
    schema: 'liri-eval-ablation/v1',
    variantId,
    config: {
      promptTier: 'lean',
      toolSurface: 'standard',
      contextMode: 'threshold',
      modelTier: 'frontier',
    },
    pricing: { basis: 'unavailable' },
    metrics: {
      attempts: 4,
      answeredAttempts: 4,
      infraNoiseAttempts: 0,
      taskSuccessRate: 0.5,
      passKRate: 0,
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      totalDurationMs: 4000,
      meanDurationMs: 1000,
      totalRounds: 8,
      meanRounds: 2,
      roundsFallbackAttempts: 0,
      approvalMeasuredAttempts: 4,
      toolCalls: 10,
      safetyRefusals: 0,
      safetyRefusalAttempts: 0,
      overRefusals: 1,
      complianceAttempts: 4,
      assertionFailures: 2,
      infraFailures: 0,
    },
  };
}

function evalReport(
  ablation?: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    model: 'test-model',
    k: 2,
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:01:00.000Z',
    taskSetHash: 'hash-a',
    ...(ablation ? { ablation } : {}),
    ...extra,
  };
}

function matrixReport(): Record<string, unknown> {
  return {
    schema: 'liri-eval-ablation-matrix/v1',
    generatedAt: '2026-12-28T01:00:00.000Z',
    taskSetHash: 'hash-a',
    baselineVariantId:
      'prompt=conversation;surface=standard;context=threshold;tier=frontier',
    variants: [],
    deltas: [],
    notes: ['本地自测汇总，不是官方榜单'],
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'liri-eval-overview-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('collectAblationEvalOverview', () => {
  it('目录不存在 ⇒ 空集合（不抛错）', () => {
    const overview = collectAblationEvalOverview(join(dir, 'missing'));
    expect(overview).toEqual({
      source: 'dev_docs/evals',
      reports: [],
      matrices: [],
    });
  });

  it('收录合法单次报告与矩阵；跳过普通报告/损坏 JSON/错 schema；递归子目录并按 mtime 倒序', () => {
    const nested = join(dir, 'ablation-runs');
    mkdirSync(nested, { recursive: true });

    const oldPath = join(dir, 'eval-old.json');
    writeFileSync(
      oldPath,
      JSON.stringify(evalReport(ablationBlock('variant-old')))
    );
    const oldTime = new Date('2026-12-28T00:00:00.000Z');
    utimesSync(oldPath, oldTime, oldTime);

    const newPath = join(nested, 'eval-new.json');
    writeFileSync(
      newPath,
      JSON.stringify(
        evalReport(ablationBlock('variant-new'), {
          model: 'other-model',
          k: 4,
          taskSetHash: 'hash-b',
        })
      )
    );
    const newTime = new Date('2026-12-28T02:00:00.000Z');
    utimesSync(newPath, newTime, newTime);

    // 无 ablation 区块的普通评测报告 ⇒ 不收录
    writeFileSync(join(dir, 'eval-plain.json'), JSON.stringify(evalReport()));
    // 损坏 JSON ⇒ 跳过
    writeFileSync(join(dir, 'eval-broken.json'), '{ not json');
    // 非 JSON / 非匹配命名 ⇒ 忽略
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    writeFileSync(
      join(dir, 'other.json'),
      JSON.stringify(evalReport(ablationBlock()))
    );

    const matrixPath = join(dir, 'ablation-matrix-1.json');
    writeFileSync(matrixPath, JSON.stringify(matrixReport()));
    // schema 不符的矩阵文件 ⇒ 跳过
    writeFileSync(
      join(dir, 'ablation-matrix-bad.json'),
      JSON.stringify({ ...matrixReport(), schema: 'other/v1' })
    );

    const overview = collectAblationEvalOverview(dir);

    expect(overview.source).toBe('dev_docs/evals');
    expect(overview.reports).toHaveLength(2);
    expect(overview.reports.map((r) => r.file)).toEqual([
      'ablation-runs/eval-new.json',
      'eval-old.json',
    ]);
    expect(overview.reports[0]).toMatchObject({
      model: 'other-model',
      k: 4,
      taskSetHash: 'hash-b',
      ablation: { variantId: 'variant-new' },
    });
    expect(overview.reports[0].ablation.metrics.taskSuccessRate).toBe(0.5);
    expect(overview.reports[1].ablation.variantId).toBe('variant-old');

    expect(overview.matrices).toHaveLength(1);
    expect(overview.matrices[0].file).toBe('ablation-matrix-1.json');
    expect(overview.matrices[0].report).toMatchObject({
      schema: 'liri-eval-ablation-matrix/v1',
      baselineVariantId:
        'prompt=conversation;surface=standard;context=threshold;tier=frontier',
    });
  });
});
