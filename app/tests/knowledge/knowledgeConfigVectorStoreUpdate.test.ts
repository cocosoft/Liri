/**
 * KnowledgeConfig.update 非法 falsy vectorStore 不清空既有配置回归（issue #2523）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-config-vector-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后交给系统清理
  }
});

describe('KnowledgeConfig.update vectorStore 非法值（issue #2523）', () => {
  it('falsy/字符串非法值保留既有配置；null 显式清除；合法对象仍生效', () => {
    const cfg = new KnowledgeConfig();
    cfg.update({
      vectorStore: { type: 'jsonl', topK: 5, minScore: 0.3 },
    });
    expect(cfg.vectorStore?.topK).toBe(5);

    cfg.update({ vectorStore: false as never });
    expect(cfg.vectorStore?.topK).toBe(5);

    cfg.update({ vectorStore: 0 as never });
    expect(cfg.vectorStore?.topK).toBe(5);

    cfg.update({ vectorStore: '' as never });
    expect(cfg.vectorStore?.topK).toBe(5);

    cfg.update({ vectorStore: 'bad' as never });
    expect(cfg.vectorStore?.topK).toBe(5);

    cfg.update({ vectorStore: { type: 'jsonl', topK: 7, minScore: 0.5 } });
    expect(cfg.vectorStore?.topK).toBe(7);

    cfg.update({ vectorStore: null as never });
    expect(cfg.vectorStore).toBeUndefined();
  });
});
