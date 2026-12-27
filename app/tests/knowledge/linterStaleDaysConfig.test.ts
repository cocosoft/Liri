/**
 * Issue #207：KnowledgeLinter 新鲜度阈值应读取 linter.staleDays / KNOWLEDGE_STALE_DAYS。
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
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeLinter } from '@openliri/knowledge/KnowledgeLinter';

let home: string;
let previousOverride: string | null;
let previousStaleEnv: string | undefined;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousStaleEnv = process.env.KNOWLEDGE_STALE_DAYS;
  home = mkdtempSync(join(tmpdir(), 'kb-linter-stale-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  const file = join(home, 'knowledge', 'old.md');
  writeFileSync(file, '---\ntitle: Old Doc\n---\n\n# Old\n正文', 'utf-8');
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(file, twoDaysAgo, twoDaysAgo);
});

afterEach(() => {
  if (previousStaleEnv === undefined) {
    delete process.env.KNOWLEDGE_STALE_DAYS;
  } else {
    process.env.KNOWLEDGE_STALE_DAYS = previousStaleEnv;
  }
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLinter staleDays 配置', () => {
  it('KNOWLEDGE_STALE_DAYS 生效，默认 90 天保持', async () => {
    process.env.KNOWLEDGE_STALE_DAYS = '1';
    const withEnv = await new KnowledgeLinter().lintAll();
    expect(
      withEnv.issues.some(
        (i) => i.category === 'freshness' && i.docPath === 'old.md'
      )
    ).toBe(true);

    delete process.env.KNOWLEDGE_STALE_DAYS;
    const withDefault = await new KnowledgeLinter().lintAll();
    expect(withDefault.issues.some((i) => i.category === 'freshness')).toBe(
      false
    );
  });
});
