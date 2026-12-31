import { afterEach, describe, expect, it } from 'bun:test';

import {
  buildStdioMcpConfig,
  createLazyMcpProxyTool,
  createMcpToolAdapter,
  splitMcpArgs,
} from '../../src/tools/packs/mcpBridgeCommon';

const envKeys = [
  'LIRI_TEST_MCP_COMMAND',
  'LIRI_TEST_MCP_ARGS',
  'LIRI_TEST_MCP_AUTOSTART',
  'TEST_MCP_WORKSPACE_ROOT',
] as const;
const previous = new Map<string, string | undefined>();

function saveEnv(): void {
  for (const key of envKeys) {
    if (!previous.has(key)) previous.set(key, process.env[key]);
    delete process.env[key];
  }
}

afterEach(() => {
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('mcpBridgeCommon (P0-1)', () => {
  it('parses JSON arrays and whitespace args', () => {
    expect(splitMcpArgs('["run", "a.ts"]')).toEqual(['run', 'a.ts']);
    expect(splitMcpArgs('run  a.ts')).toEqual(['run', 'a.ts']);
    expect(splitMcpArgs(undefined)).toEqual([]);
  });

  it('builds stdio config with explicit command/args and forwarded env', () => {
    saveEnv();
    process.env['LIRI_TEST_MCP_COMMAND'] = 'bun';
    process.env['LIRI_TEST_MCP_ARGS'] = '["run","server.ts"]';
    process.env['TEST_MCP_WORKSPACE_ROOT'] = '/ws';
    const config = buildStdioMcpConfig({
      bridge: 'test',
      packageSpecifier: '@openliri/missing-test-mcp/server',
      devRepo: {
        repo: 'liri-missing-mcp',
        entry: 'packages/missing/src/server.ts',
      },
      commandEnvNames: ['LIRI_TEST_MCP_COMMAND'],
      argsEnvNames: ['LIRI_TEST_MCP_ARGS'],
      autoStartEnvNames: ['LIRI_TEST_MCP_AUTOSTART'],
      forwardEnvNames: ['TEST_MCP_WORKSPACE_ROOT'],
    });
    expect(config).toMatchObject({
      type: 'stdio',
      command: 'bun',
      args: ['run', 'server.ts'],
      scope: 'user',
      env: { TEST_MCP_WORKSPACE_ROOT: '/ws' },
    });
  });

  it('returns null without config and null with unresolved autostart', () => {
    saveEnv();
    expect(
      buildStdioMcpConfig({
        bridge: 'test',
        packageSpecifier: '@openliri/missing-test-mcp/server',
        devRepo: {
          repo: 'liri-missing-mcp',
          entry: 'packages/missing/src/server.ts',
        },
        commandEnvNames: ['LIRI_TEST_MCP_COMMAND'],
        argsEnvNames: ['LIRI_TEST_MCP_ARGS'],
        autoStartEnvNames: ['LIRI_TEST_MCP_AUTOSTART'],
      })
    ).toBeNull();
    process.env['LIRI_TEST_MCP_AUTOSTART'] = 'true';
    expect(
      buildStdioMcpConfig({
        bridge: 'test',
        packageSpecifier: '@openliri/missing-test-mcp/server',
        devRepo: {
          repo: 'liri-missing-mcp',
          entry: 'packages/missing/src/server.ts',
        },
        commandEnvNames: ['LIRI_TEST_MCP_COMMAND'],
        argsEnvNames: ['LIRI_TEST_MCP_ARGS'],
        autoStartEnvNames: ['LIRI_TEST_MCP_AUTOSTART'],
      })
    ).toBeNull();
  });

  it('creates lazy proxy tool with schema, readOnly and env_unavailable', async () => {
    const tool = createLazyMcpProxyTool({
      spec: {
        name: 'demo_read',
        description: 'demo',
        params: [
          { name: 'path', type: 'string', description: 'path', required: true },
          {
            name: 'mode',
            type: 'string',
            description: 'mode',
            enum: ['a', 'b'],
          },
        ],
      },
      readOnly: true,
      unavailableMessage: 'demo-mcp unavailable',
      loadTools: async () => null,
    });
    expect(tool.name).toBe('demo_read');
    expect(tool.inputJSONSchema).toMatchObject({
      required: ['path'],
      properties: { mode: { enum: ['a', 'b'] } },
    });
    expect(tool.isReadOnly()).toBe(true);
    const result = (await tool.execute({ path: 'x' }, {} as never)) as {
      success: boolean;
      failureKind: string;
      error: string;
    };
    expect(result).toMatchObject({
      success: false,
      failureKind: 'env_unavailable',
      error: 'demo-mcp unavailable',
    });
  });

  it('adapts MCP tools with canonical name, aliases and readOnly classification', () => {
    const tool = createMcpToolAdapter(
      {
        name: 'office_edit',
        description: 'edit',
        parameters: [],
        aliases: [],
      } as never,
      () => ({}),
      {
        serverName: 'office-mcp',
        canonicalNames: { office_edit: 'office:edit' },
        readOnlyTools: new Set(['office:edit']),
        addCanonicalUnderscoreAlias: true,
      }
    );
    expect(tool.name).toBe('office:edit');
    expect(tool.isReadOnly()).toBe(true);
    expect(tool.aliases).toContain('office_edit');
    expect(tool.aliases).toContain('office_edit');
    expect(tool.riskClass).toBe('read');
  });
});
