import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_DSH_COMMAND_TOOL_NAME,
  createLiriDshCommandTool,
} from './dshCommandTool';

describe('createLiriDshCommandTool', () => {
  test('maps successful command result to Liri tool result', async () => {
    const calls: Array<{ line: string; cwd?: string }> = [];
    const tool = createLiriDshCommandTool(
      {
        executeCommand: async (line, options) => {
          calls.push({ line, ...(options?.cwd ? { cwd: options.cwd } : {}) });
          return {
            executed: true,
            commandId: 'cmd-1',
            result: { kind: 'success', text: 'current preset workspace-write' },
          };
        },
      },
      { timeoutMs: 1234 }
    );
    expect(tool.name).toBe(DEFAULT_DSH_COMMAND_TOOL_NAME);
    expect(tool.riskClass).toBe('write');
    expect(tool.isReadOnly()).toBe(false);
    const result = (await tool.execute(
      { line: ' /permission ', cwd: ' /workspace ' },
      {}
    )) as { success: boolean; output?: string; data?: unknown };
    expect(calls).toEqual([{ line: '/permission', cwd: '/workspace' }]);
    expect(result.success).toBe(true);
    expect(result.output).toBe('current preset workspace-write');
  });

  test('returns failure for missing input, unknown command, command error and throws', async () => {
    const tool = createLiriDshCommandTool({
      executeCommand: async (line) => {
        if (line === '/unknown') return { executed: false };
        if (line === '/fail') {
          return {
            executed: true,
            result: { kind: 'error', text: 'bad args' },
          };
        }
        throw new Error('bridge down');
      },
    });
    const missing = (await tool.execute({}, {})) as {
      success: boolean;
      failureKind?: string;
    };
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('INVALID_ARGUMENT');

    const unknown = (await tool.execute({ line: '/unknown' }, {})) as {
      success: boolean;
      failureKind?: string;
    };
    expect(unknown.success).toBe(false);
    expect(unknown.failureKind).toBe('COMMAND_NOT_EXECUTED');

    const failed = (await tool.execute({ line: '/fail' }, {})) as {
      success: boolean;
      failureKind?: string;
      error?: string;
    };
    expect(failed.success).toBe(false);
    expect(failed.failureKind).toBe('DSH_COMMAND_ERROR');
    expect(failed.error).toBe('bad args');

    const thrown = (await tool.execute({ line: '/boom' }, {})) as {
      success: boolean;
      failureKind?: string;
      error?: string;
    };
    expect(thrown.success).toBe(false);
    expect(thrown.failureKind).toBe('DSH_COMMAND_FAILED');
    expect(thrown.error).toContain('bridge down');
  });
});
