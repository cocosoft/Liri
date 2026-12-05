/**
 * P1-4（2026-12-05）：MCP stdio server 的 spawn cwd 验收。
 *
 * 判据（报告 §7.9）：
 * 1. 配置含 `cwd` ⇒ 原样使用；
 * 2. 缺省 ⇒ 回落 `resolveProjectRoot()`，不继承进程 cwd。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildStdioTransportOptions } from '@openliri/service/services/mcp/client';
import type { McpStdioServerConfig } from '@openliri/service/services/mcp/types';

const BASE: McpStdioServerConfig = {
  type: 'stdio',
  command: 'node',
  args: [],
};

describe('P1-4：MCP stdio 传输 cwd', () => {
  it('配置 cwd 优先', () => {
    const opts = buildStdioTransportOptions({
      ...BASE,
      cwd: '/plugins/mcp-server',
    });
    expect(opts.cwd).toBe('/plugins/mcp-server');
  });

  it('缺省回落 resolveProjectRoot()（LIRI_PROJECT_DIR）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-mcp-cwd-'));
    const previous = process.env.LIRI_PROJECT_DIR;
    process.env.LIRI_PROJECT_DIR = dir;
    try {
      const opts = buildStdioTransportOptions(BASE);
      expect(opts.cwd).toBe(dir);
    } finally {
      if (previous === undefined) delete process.env.LIRI_PROJECT_DIR;
      else process.env.LIRI_PROJECT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('args / env 按配置透传', () => {
    const opts = buildStdioTransportOptions({
      ...BASE,
      args: ['--serve'],
      env: { MCP_TOKEN: 'x' },
    });
    expect(opts.args).toEqual(['--serve']);
    expect(opts.env).toEqual({ MCP_TOKEN: 'x' });
  });
});
