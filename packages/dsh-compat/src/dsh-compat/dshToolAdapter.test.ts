import { describe, expect, test } from 'bun:test';

import type { DshBridgeClient } from './bridgeClient';
import {
  createLiriDshTool,
  createLiriDshTools,
  mapDshToolDescriptor,
  toLiriDshToolName,
  toLiriToolResult,
} from './dshToolAdapter';

const pingDescriptor = {
  name: 'ping',
  description: 'Ping tool',
  parameters: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Message to echo' },
    },
    required: ['message'],
  },
};

describe('dshToolAdapter', () => {
  test('maps names and descriptors with conservative default risk', () => {
    expect(toLiriDshToolName('ping')).toBe('dsh__ping');
    expect(toLiriDshToolName('ping', 'custom_')).toBe('custom_ping');
    const mapped = mapDshToolDescriptor(pingDescriptor);
    expect(mapped).toEqual({
      liriName: 'dsh__ping',
      dshName: 'ping',
      description: 'Ping tool',
      inputJSONSchema: pingDescriptor.parameters,
      riskClass: 'write',
    });
    expect(
      mapDshToolDescriptor(pingDescriptor, {
        classifyRisk: () => 'read',
      }).riskClass
    ).toBe('read');
  });

  test('executes bridge call and maps success result', async () => {
    const calls: Array<{
      name: string;
      args: Record<string, unknown>;
      timeoutMs?: number;
    }> = [];
    const client = {
      callTool: async (
        name: string,
        args: Record<string, unknown>,
        options: { timeoutMs?: number } = {}
      ) => {
        calls.push({
          name,
          args,
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        });
        return {
          isError: false,
          content: [{ type: 'text', text: `pong:${String(args.message)}` }],
          value: `pong:${String(args.message)}`,
        };
      },
    } as unknown as DshBridgeClient;
    const tool = createLiriDshTool(pingDescriptor, client, {
      callTimeoutMs: 1234,
    });
    expect(tool.name).toBe('dsh__ping');
    expect(tool.riskClass).toBe('write');
    expect(tool.isReadOnly()).toBe(false);
    expect(tool.isDestructive?.()).toBe(true);
    expect(tool.isConcurrencySafe({})).toBe(false);
    const info = tool.getInfo();
    expect(info.name).toBe('dsh__ping');
    expect(info.params).toEqual([
      {
        name: 'message',
        type: 'string',
        description: 'Message to echo',
        required: true,
      },
    ]);
    const result = (await tool.execute({ message: 'hi' }, {})) as {
      success: boolean;
      output?: string;
      data?: unknown;
    };
    expect(result.success).toBe(true);
    expect(result.output).toBe('pong:hi');
    expect(result.data).toBe('pong:hi');
    expect(calls).toEqual([
      { name: 'ping', args: { message: 'hi' }, timeoutMs: 1234 },
    ]);
  });

  test('classifies read risk as read-only tool', () => {
    const client = {
      callTool: async () => ({ isError: false, content: [] }),
    } as unknown as DshBridgeClient;
    const tool = createLiriDshTool(pingDescriptor, client, {
      classifyRisk: () => 'read',
    });
    expect(tool.riskClass).toBe('read');
    expect(tool.isReadOnly()).toBe(true);
    expect(tool.isDestructive?.()).toBe(false);
    expect(tool.isConcurrencySafe()).toBe(true);
  });

  test('blocks call when authorize denies or throws', async () => {
    let called = 0;
    const client = {
      callTool: async () => {
        called += 1;
        return { isError: false, content: [] };
      },
    } as unknown as DshBridgeClient;
    const denied = createLiriDshTool(pingDescriptor, client, {
      authorize: async () => false,
    });
    const deniedResult = (await denied.execute({ message: 'x' }, {})) as {
      success: boolean;
      failureKind?: string;
    };
    expect(deniedResult.success).toBe(false);
    expect(deniedResult.failureKind).toBe('permission_denied');
    expect(called).toBe(0);

    const errors: unknown[] = [];
    const throwing = createLiriDshTool(pingDescriptor, client, {
      authorize: () => {
        throw new Error('policy down');
      },
      onCallError: (info) => errors.push(info.error),
    });
    const throwResult = (await throwing.execute({ message: 'x' }, {})) as {
      success: boolean;
      error?: string;
    };
    expect(throwResult.success).toBe(false);
    expect(String(throwResult.error)).toContain('policy down');
    expect(errors).toHaveLength(1);
    expect(called).toBe(0);
  });

  test('maps bridge error result and thrown call errors', async () => {
    expect(
      toLiriToolResult({
        isError: true,
        content: [{ type: 'text', text: 'denied by dsh' }],
        error: { message: 'gate denied', code: 'POLICY_DENIED' },
      })
    ).toMatchObject({
      success: false,
      error: 'gate denied',
      status: 'failure',
      failureKind: 'POLICY_DENIED',
    });

    const failing = {
      callTool: async () => {
        throw new Error('bridge offline');
      },
    } as unknown as DshBridgeClient;
    const errorEvents: unknown[] = [];
    const tool = createLiriDshTool(pingDescriptor, failing, {
      onCallError: (info) => errorEvents.push(info.error),
    });
    const result = (await tool.execute({ message: 'x' }, {})) as {
      success: boolean;
      error?: string;
    };
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('bridge offline');
    expect(errorEvents).toHaveLength(1);
  });

  test('createLiriDshTools maps a list', () => {
    const client = {
      callTool: async () => ({ isError: false, content: [] }),
    } as unknown as DshBridgeClient;
    const tools = createLiriDshTools([pingDescriptor], client);
    expect(tools.map((tool) => tool.name)).toEqual(['dsh__ping']);
  });
});
