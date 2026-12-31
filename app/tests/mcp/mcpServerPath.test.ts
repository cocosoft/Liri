import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  describeMcpServerResolution,
  resolveMcpServerEntry,
} from '../../src/tools/packs/mcpServerPath';

const dirs: string[] = [];
const prev = process.env['LIRI_MCP_DEV_ROOT'];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  if (prev === undefined) delete process.env['LIRI_MCP_DEV_ROOT'];
  else process.env['LIRI_MCP_DEV_ROOT'] = prev;
});

describe('resolveMcpServerEntry', () => {
  it('未安装且未配置 LIRI_MCP_DEV_ROOT 时返回 null（不再隐式指向 packages/*）', () => {
    delete process.env['LIRI_MCP_DEV_ROOT'];
    expect(
      resolveMcpServerEntry('@openliri/__missing_mcp_test__/server', {
        repo: 'liri-missing-mcp',
        entry: 'packages/missing/src/server.ts',
      })
    ).toBeNull();
    expect(
      describeMcpServerResolution('@openliri/__missing_mcp_test__/server', {
        repo: 'liri-missing-mcp',
        entry: 'packages/missing/src/server.ts',
      })
    ).toEqual({
      source: 'unresolved',
      path: null,
      devRootConfigured: false,
    });
  });

  it('显式配置 LIRI_MCP_DEV_ROOT 时可解析独立仓库入口', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-mcp-dev-'));
    dirs.push(root);
    const entry = join(
      root,
      'liri-missing-mcp',
      'packages/missing/src/server.ts'
    );
    mkdirSync(join(root, 'liri-missing-mcp', 'packages/missing/src'), {
      recursive: true,
    });
    writeFileSync(entry, '// test entry\n');
    process.env['LIRI_MCP_DEV_ROOT'] = root;
    expect(
      resolveMcpServerEntry('@openliri/__missing_mcp_test__/server', {
        repo: 'liri-missing-mcp',
        entry: 'packages/missing/src/server.ts',
      })
    ).toBe(entry);
    expect(
      describeMcpServerResolution('@openliri/__missing_mcp_test__/server', {
        repo: 'liri-missing-mcp',
        entry: 'packages/missing/src/server.ts',
      })
    ).toEqual({
      source: 'dev-root',
      path: entry,
      devRootConfigured: true,
    });
  });
});
