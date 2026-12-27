/**
 * Issue #1323: 外部 Markdown 授权满额时 re-grant 已存在路径不得误淘汰其它授权
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  externalMarkdownGrants,
  grantExternalMarkdownPath,
  hasActiveMarkdownGrant,
} from '../../src/infrastructure/http/handlers/notebook-store';

beforeEach(() => {
  externalMarkdownGrants.clear();
});

afterAll(() => {
  externalMarkdownGrants.clear();
});

describe('外部 Markdown 授权容量淘汰 (#1323)', () => {
  it('满额后重新打开已授权路径保留其它授权，新路径淘汰最旧一条', () => {
    const paths = Array.from(
      { length: 100 },
      (_, index) => `/tmp/ext-${index}.md`
    );
    for (const path of paths) grantExternalMarkdownPath(path);
    expect(externalMarkdownGrants.size).toBe(100);

    // 重新授权已存在的中间路径：不淘汰 ext-0，容量保持 100
    grantExternalMarkdownPath(paths[50]);
    const now = Date.now();
    expect(externalMarkdownGrants.size).toBe(100);
    expect(hasActiveMarkdownGrant(paths[0], now)).toBe(true);
    expect(hasActiveMarkdownGrant(paths[50], now)).toBe(true);

    // 再授权新路径：仅淘汰最旧的 ext-0，ext-1 与最近重开的 ext-50 仍有效
    grantExternalMarkdownPath('/tmp/ext-100.md');
    expect(externalMarkdownGrants.size).toBe(100);
    expect(hasActiveMarkdownGrant(paths[0], now)).toBe(false);
    expect(hasActiveMarkdownGrant(paths[1], now)).toBe(true);
    expect(hasActiveMarkdownGrant(paths[50], now)).toBe(true);
    expect(hasActiveMarkdownGrant('/tmp/ext-100.md', now)).toBe(true);
  });
});
