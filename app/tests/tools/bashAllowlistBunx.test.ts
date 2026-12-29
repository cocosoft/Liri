/**
 * #1880：bash 允许命令白名单补齐 bunx（与 npx / bun 同族）。
 */
import { describe, expect, it } from 'bun:test';
import { isBaseCommandAllowed } from '@openliri/tool-runtime/bash/bashCommandPolicy';

describe('#1880 bash allowlist bunx', () => {
  it('bunx 与 npx / bun 同口径放行', () => {
    expect(isBaseCommandAllowed('bunx')).toBe(true);
    expect(isBaseCommandAllowed('npx')).toBe(true);
    expect(isBaseCommandAllowed('bun')).toBe(true);
  });
});
