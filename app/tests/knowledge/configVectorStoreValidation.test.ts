/**
 * Issue #482：KnowledgeConfig vectorStore 配置校验。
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
  home = mkdtempSync(join(tmpdir(), 'kb-config-vs-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(
    join(home, 'config', 'knowledge.json'),
    JSON.stringify({
      vectorStore: { type: 'bad', topK: -5, minScore: 5 },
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

describe('KnowledgeConfig vectorStore 校验', () => {
  it('加载/更新非法 vectorStore 被纠正或忽略，合法值保留', async () => {
    const cfg = await KnowledgeConfig.load();
    expect(cfg.vectorStore).toEqual({
      type: 'jsonl',
      topK: 5,
      minScore: 0.3,
    });

    cfg.update({
      vectorStore: { type: 'sqlite_vec', topK: 10, minScore: 0.6 },
    });
    expect(cfg.vectorStore).toEqual({
      type: 'sqlite_vec',
      topK: 10,
      minScore: 0.6,
    });

    cfg.update({
      vectorStore: { type: 'bad', topK: 0, minScore: -1 } as never,
    });
    expect(cfg.vectorStore).toEqual({
      type: 'sqlite_vec',
      topK: 10,
      minScore: 0.6,
    });

    cfg.update({ vectorStore: 'bad' as never });
    expect(cfg.vectorStore).toEqual({
      type: 'sqlite_vec',
      topK: 10,
      minScore: 0.6,
    });
  });
});
