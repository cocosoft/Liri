// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：README 本地链接校验器单测。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findBrokenLocalLinks } from '../../scripts/check-readme-links';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-readme-links-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'exists.md'), '# ok\n', 'utf-8');
  return dir;
}

describe('check-readme-links：本地链接解析', () => {
  test('可解析本地链接 / 锚点 / 外链通过', () => {
    const dir = makeFixture();
    const md = [
      '[doc](exists.md)',
      '[anchor](#section)',
      '[web](https://example.com/a.md)',
      '[mail](mailto:a@b.com)',
      '![img](exists.md)',
    ].join('\n');
    expect(findBrokenLocalLinks(md, dir)).toEqual([]);
  });

  test('缺失本地链接按行号报告', () => {
    const dir = makeFixture();
    const md = [
      '# 标题',
      '[ok](exists.md#part)',
      '[broken](missing/README.md)',
    ].join('\n');
    expect(findBrokenLocalLinks(md, dir)).toEqual([
      { line: 3, target: 'missing/README.md' },
    ]);
  });

  test('代码块内的链接文本不检查', () => {
    const dir = makeFixture();
    const md = ['```md', '[not-a-link](missing.md)', '```'].join('\n');
    expect(findBrokenLocalLinks(md, dir)).toEqual([]);
  });
});
