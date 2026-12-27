/**
 * Issue #362：KnowledgeConfig.load 应校验并纠正文件中的非法配置值。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-config-load-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(
    join(home, 'config', 'knowledge.json'),
    JSON.stringify({
      search: {
        keywordWeight: 'bad',
        semanticWeight: -1,
        semanticThreshold: 0.7,
        knowledgeDocBoost: 0.8,
      },
      linter: { staleDays: 'x', maxIssues: -2 },
      scheduler: { intervalMs: 0, runOnStart: 'yes' },
      compiler: {
        minPagesPerFile: 0,
        maxPagesPerFile: 1,
        qualityLintThreshold: -1,
      },
      ocrEnabled: 'yes',
    }),
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeConfig.load 文件值校验', () => {
  it('非法文件字段回退默认值，合法字段保留', async () => {
    const cfg = await KnowledgeConfig.load();
    expect(cfg.search.keywordWeight).toBe(0.4);
    expect(cfg.search.semanticWeight).toBe(0.6);
    expect(cfg.search.semanticThreshold).toBe(0.7);
    expect(cfg.search.knowledgeDocBoost).toBe(0.8);
    expect(cfg.linter.staleDays).toBe(90);
    expect(cfg.linter.maxIssues).toBe(100);
    expect(cfg.scheduler.intervalMs).toBe(300_000);
    expect(cfg.scheduler.runOnStart).toBe(false);
    expect(cfg.compiler.minPagesPerFile).toBe(2);
    expect(cfg.compiler.maxPagesPerFile).toBe(8);
    expect(cfg.compiler.qualityLintThreshold).toBe(3);
    expect(cfg.ocrEnabled).toBe(false);
  });
});
