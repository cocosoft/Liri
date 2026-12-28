/**
 * AgentTool.cwd 参数透传回归（issue #600）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import type { Tool } from '../../../src/tools/types/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

interface Captured {
  cwd?: string;
}

function installEngine(tool: AgentTool): Captured[] {
  const calls: Captured[] = [];
  Reflect.set(tool, 'engine', {
    execute: async (params: {
      toolContext?: { options?: { cwd?: string } };
    }) => {
      calls.push({ cwd: params.toolContext?.options?.cwd });
      return {
        output: 'ok',
        completed: true,
        timedOut: false,
        tokenUsage: { totalTokens: 1 },
      };
    },
    abort: () => true,
    ownerSessionId: () => undefined,
  });
  return calls;
}

function makeContext(cwd: string): ToolUseContext {
  return {
    options: { cwd },
    abortController: new AbortController(),
    messages: [],
  } as unknown as ToolUseContext;
}

describe('AgentTool.cwd 参数透传（issue #600）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [
      fakeTool('grep'),
      fakeTool('glob'),
      fakeTool('file_read'),
    ]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('单代理引擎路径：cwd 覆盖子代理 options.cwd 且不修改父 context', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);
    const parentContext = makeContext('/parent');

    const result = await tool.execute(
      {
        description: '任务',
        prompt: 'x'.repeat(600),
        cwd: '/custom/project',
      },
      parentContext
    );

    expect(result.status).toBe('success');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cwd).toBe('/custom/project');
    expect(parentContext.options.cwd).toBe('/parent');
  });

  test('Swarm worker 路径：cwd 传给 worker 引擎上下文', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);

    await tool.execute(
      {
        description: '批次',
        prompt: '总任务',
        cwd: '/custom/swarm',
        tasks: [{ id: 't1', description: '子任务', prompt: 'p' }],
      },
      makeContext('/parent')
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cwd).toBe('/custom/swarm');
  });

  test('不传 cwd ⇒ 保持父级 options.cwd；非法 cwd 被 validateInput 拒绝', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);

    await tool.execute(
      { description: '任务', prompt: 'x'.repeat(600) },
      makeContext('/parent')
    );
    expect(calls[0]?.cwd).toBe('/parent');

    const blank = tool.validateInput({
      description: '任务',
      prompt: 'p',
      cwd: '   ',
    });
    expect(blank.result).toBe(false);
    if (blank.result) throw new Error('expected cwd blank failure');
    expect(blank.message).toContain('cwd');

    const wrongType = tool.validateInput({
      description: '任务',
      prompt: 'p',
      cwd: 123,
    });
    expect(wrongType.result).toBe(false);
    if (wrongType.result) throw new Error('expected cwd type failure');
    expect(wrongType.message).toContain('cwd');
  });
});
