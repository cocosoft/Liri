/**
 * Issue #1632：KnowledgeDedupStrategy check/register 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeDedupStrategy } from '@openliri/knowledge/KnowledgeDedupStrategy';

let dir: string;
let strategy: KnowledgeDedupStrategy;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-dedup-guard-'));
  strategy = new KnowledgeDedupStrategy(dir, { enableFuzzy: true });
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeDedupStrategy 入参守卫', () => {
  it('非字符串 content/title 安全返回；正常注册查重不回归', async () => {
    expect(await strategy.check('T', 123 as never)).toEqual({
      isDuplicate: false,
      similarity: 0,
    });
    expect(await strategy.check(123 as never, 'content')).toEqual({
      isDuplicate: false,
      similarity: 0,
    });
    expect(() =>
      strategy.register(123 as never, 'a.md', 'content')
    ).not.toThrow();

    strategy.register('T', 'a.md', 'content');
    expect(await strategy.check('T', 'content')).toMatchObject({
      isDuplicate: true,
    });
  });
});
