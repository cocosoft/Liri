import { describe, expect, it } from 'bun:test';

import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  createToolSeamFromTools,
  toolDescriptorFromTool,
} from '../../src/tools/adapters/toolSeamAdapter';

function fakeTool(overrides: Record<string, unknown>): Tool {
  return {
    name: 'demo',
    description: 'demo tool',
    inputJSONSchema: { type: 'object' },
    outputJsonSchema: { type: 'object' },
    riskClass: 'read',
    isReadOnly: () => true,
    execute: async () => ({ success: true, data: { ok: true } }),
    getInfo: () => ({
      name: 'demo',
      description: 'demo tool',
      inputJSONSchema: { type: 'object' },
      outputJsonSchema: { type: 'object' },
    }),
    ...overrides,
  } as unknown as Tool;
}

describe('K2-0 ToolSeam adapter', () => {
  it('maps tool descriptors from Liri Tool metadata', () => {
    const descriptor = toolDescriptorFromTool(fakeTool({}));
    expect(descriptor).toMatchObject({
      name: 'demo',
      description: 'demo tool',
      readOnly: true,
      riskClass: 'read',
    });
    expect(descriptor.inputSchema).toEqual({ type: 'object' });
    expect(descriptor.outputSchema).toEqual({ type: 'object' });
  });

  it('executes through the existing Tool and normalizes success/failure', async () => {
    const calls: unknown[] = [];
    const seam = createToolSeamFromTools([
      fakeTool({
        execute: async (input: unknown) => {
          calls.push(input);
          return input && (input as { fail?: boolean }).fail
            ? { success: false, error: 'boom', failureKind: 'invalid_args' }
            : { success: true, data: { echoed: input } };
        },
      }),
    ]);
    expect(seam.list().map((d) => d.name)).toEqual(['demo']);
    const ok = await seam.execute({ name: 'demo', input: { fail: false } });
    expect(ok).toEqual({
      status: 'success',
      data: { echoed: { fail: false } },
    });
    expect(calls.length).toBe(1);
    const failed = await seam.execute({ name: 'demo', input: { fail: true } });
    expect(failed).toMatchObject({
      status: 'failure',
      error: 'boom',
      failureKind: 'invalid_args',
    });
    const missing = await seam.execute({ name: 'missing', input: {} });
    expect(missing.status).toBe('failure');
    expect(missing.failureKind).toBe('tool_failure');
  });

  it('maps thrown tool exceptions to structured tool_failure', async () => {
    const seam = createToolSeamFromTools([
      fakeTool({
        name: 'thrower',
        execute: async () => {
          throw new Error('kaboom');
        },
      }),
    ]);
    const result = await seam.execute({ name: 'thrower', input: {} });
    expect(result).toEqual({
      status: 'failure',
      error: 'kaboom',
      failureKind: 'tool_failure',
    });
  });
});
