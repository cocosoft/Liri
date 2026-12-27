/**
 * Issue #351：KnowledgeConfig.update 对非法配置值校验并保留当前有效值。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-config-validate-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeConfig.update 非法值校验', () => {
  it('非法字段保留当前值，合法字段生效，保存结果合法', async () => {
    const cfg = new KnowledgeConfig();
    cfg.update({
      search: {
        keywordWeight: 'bad',
        semanticWeight: -1,
        semanticThreshold: 0.5,
        knowledgeDocBoost: 0.8,
      },
      linter: { staleDays: 'abc', maxIssues: -5 },
      scheduler: { intervalMs: 0, runOnStart: 'yes' },
      compiler: {
        minPagesPerFile: 0,
        maxPagesPerFile: 1,
        qualityLintThreshold: -1,
      },
      ocrEnabled: 'yes',
    } as never);

    expect(cfg.search.keywordWeight).toBe(0.4);
    expect(cfg.search.semanticWeight).toBe(0.6);
    expect(cfg.search.semanticThreshold).toBe(0.5);
    expect(cfg.search.knowledgeDocBoost).toBe(0.8);
    expect(cfg.linter.staleDays).toBe(90);
    expect(cfg.linter.maxIssues).toBe(100);
    expect(cfg.scheduler.intervalMs).toBe(300_000);
    expect(cfg.scheduler.runOnStart).toBe(false);
    expect(cfg.compiler.minPagesPerFile).toBe(2);
    expect(cfg.compiler.maxPagesPerFile).toBe(8);
    expect(cfg.compiler.qualityLintThreshold).toBe(3);
    expect(cfg.ocrEnabled).toBe(false);

    cfg.update({
      linter: { staleDays: 7, maxIssues: 10 },
      compiler: {
        minPagesPerFile: 3,
        maxPagesPerFile: 5,
        qualityLintThreshold: 2,
      },
      ocrEnabled: true,
    } as never);
    expect(cfg.linter.staleDays).toBe(7);
    expect(cfg.linter.maxIssues).toBe(10);
    expect(cfg.compiler.minPagesPerFile).toBe(3);
    expect(cfg.compiler.maxPagesPerFile).toBe(5);
    expect(cfg.ocrEnabled).toBe(true);

    await cfg.save();
    const saved = JSON.parse(
      readFileSync(join(home, 'config', 'knowledge.json'), 'utf-8')
    ) as Record<string, unknown>;
    expect(saved.ocrEnabled).toBe(true);
  });
});
