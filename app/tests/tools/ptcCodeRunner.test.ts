/**
 * PTC code_run P0 集成（Phase 1）：
 * - 本轮可见工具面 pin（排除 code_run / ask_user_question / tool_search）
 * - tools.* → 注入的子调用执行端口（含 id 配对）
 * - inspect 输出进入 data.output / output
 * - 结构化错误码透传
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  CodeRunnerTool,
  configureCodeRunner,
} from '@openliri/tool-code/CodeRunner/CodeRunnerTool';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types';

const registry = getToolRegistry();
const originalEnabled = configManager.getValue<boolean>(
  'sandbox.landlock.enabled'
);
const originalPtcFlag = process.env.FEATURE_CODE_MODE_PTC;

function stubTool(name: string): Tool {
  return {
    name,
    description: name,
    params: [],
    isConcurrencySafe: () => true,
    getInfo: () => ({
      name,
      description: name,
      enabled: true,
      params: [],
      concurrencySafe: true,
    }),
  } as unknown as Tool;
}

const owned: string[] = [];
for (const name of ['file_read', 'file_write', 'file_glob']) {
  if (!registry.getTool(name)) {
    registry.registerTool(stubTool(name));
    owned.push(name);
  }
}

afterEach(() => {
  configManager.setValue('sandbox.landlock.enabled', originalEnabled);
  configureCodeRunner({ toolWhitelist: undefined, executeSubTool: undefined });
  if (originalPtcFlag === undefined) delete process.env.FEATURE_CODE_MODE_PTC;
  else process.env.FEATURE_CODE_MODE_PTC = originalPtcFlag;
});

afterAll(() => {
  for (const name of owned) registry.unregisterTool(name);
});

function makeContext(visibleToolNames: string[], sessionId: string) {
  return {
    sessionId,
    toolUseId: 'parent-1',
    visibleToolNames,
    abortController: new AbortController(),
    options: {},
    readFileState: {},
    messages: [],
  } as never;
}

describe('code_run PTC P0', () => {
  it('tools.* 调本轮可见工具 + inspect 输出 + 子调用 id 配对', async () => {
    process.env.FEATURE_CODE_MODE_PTC = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    const calls: Array<Record<string, unknown>> = [];
    configureCodeRunner({
      executeSubTool: async (req) => {
        calls.push(req as unknown as Record<string, unknown>);
        return { ok: true, result: { content: 'hello-ptc' } };
      },
    });
    const tool = new CodeRunnerTool();
    const result = await tool.execute(
      {
        code: `
          const r = await tools.file_read({ file_path: 'a.txt' });
          inspect(r);
        `,
        description: 'read one file',
        timeoutMs: 10_000,
      },
      makeContext(
        ['file_read', 'code_run', 'ask_user_question', 'tool_search'],
        'ptc-e2e-1'
      )
    );
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(String(data.output)).toContain('hello-ptc');
    expect(data.ok).toBe(true);
    expect(data.truncated).toBeUndefined();
    expect((data.toolCalls as unknown[]).length).toBe(1);
    expect(calls[0]).toMatchObject({
      sessionId: 'ptc-e2e-1',
      parentToolCallId: 'parent-1',
      toolName: 'file_read',
      toolCallId: 'parent-1:ptc:1',
    });
  });

  it('审批等待超时取程序剩余时间（不重复叠加完整 timeoutMs）', async () => {
    process.env.FEATURE_CODE_MODE_PTC = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    const calls: Array<Record<string, unknown>> = [];
    configureCodeRunner({
      executeSubTool: async (req) => {
        calls.push(req as unknown as Record<string, unknown>);
        return { ok: true, result: null };
      },
    });
    const tool = new CodeRunnerTool();
    const result = await tool.execute(
      {
        code: `
          await new Promise((resolve) => setTimeout(resolve, 300));
          await tools.file_read({ file_path: 'a.txt' });
          inspect('ok');
        `,
        timeoutMs: 5_000,
      },
      makeContext(['file_read'], 'ptc-remaining-1')
    );
    expect(result.success).toBe(true);
    const wait = Number(calls[0]?.approvalWaitTimeoutMs);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThan(4900);
  });

  it('子调用 APPROVAL_REQUIRED 透传到 tools.<name> 的 error.code 与 toolCalls', async () => {
    process.env.FEATURE_CODE_MODE_PTC = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    configureCodeRunner({
      executeSubTool: async () => ({
        ok: false,
        error: 'needs approval',
        errorCode: 'APPROVAL_REQUIRED',
      }),
    });
    const tool = new CodeRunnerTool();
    const result = await tool.execute(
      {
        code: `
          try {
            await tools.file_write({ path: 'a', content: 'x' });
          } catch (e) {
            inspect(e.code);
          }
        `,
      },
      makeContext(['file_write'], 'ptc-e2e-2')
    );
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(String(data.output)).toContain('APPROVAL_REQUIRED');
    const calls = data.toolCalls as Array<Record<string, unknown>>;
    expect(calls[0]?.errorCode).toBe('APPROVAL_REQUIRED');
    expect(calls[0]?.ok).toBe(false);
  });

  it('排除工具不暴露（code_run / ask_user_question / tool_search）', async () => {
    process.env.FEATURE_CODE_MODE_PTC = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    configureCodeRunner({
      executeSubTool: async () => ({ ok: true, result: null }),
    });
    const tool = new CodeRunnerTool();
    const result = await tool.execute(
      {
        code: `inspect(typeof tools.code_run, typeof tools.ask_user_question, typeof tools.tool_search);`,
      },
      makeContext(
        ['file_read', 'code_run', 'ask_user_question', 'tool_search'],
        'ptc-e2e-3'
      )
    );
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(String(data.output)).toBe('undefined undefined undefined');
  });

  it('assistant/code_run 事件 output 超 10k 截断并标记 truncated，模型结果保持完整', async () => {
    process.env.FEATURE_CODE_MODE_PTC = 'true';
    configManager.setValue('sandbox.landlock.enabled', false);
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    configureCodeRunner({
      writeEvent: async (type, data) => {
        events.push({ type, data: data as Record<string, unknown> });
      },
      executeSubTool: async () => ({ ok: true, result: null }),
    });
    try {
      const tool = new CodeRunnerTool();
      const result = await tool.execute(
        {
          code: `inspect('x'.repeat(30000));`,
          timeoutMs: 10_000,
        },
        makeContext([], 'ptc-event-cap-1')
      );
      expect(result.success).toBe(true);
      const event = events.find((e) => e.type === 'assistant/code_run');
      expect(event).toBeDefined();
      expect(String(event!.data.output).length).toBeLessThanOrEqual(10_000);
      expect(event!.data.truncated).toBe(true);
      expect(
        String((result.data as Record<string, unknown>).output).length
      ).toBe(30_000);
    } finally {
      configureCodeRunner({ writeEvent: undefined });
    }
  });

  it('PTC 关闭时 description 不注入 PTC 文案，旧 code_run 行为保持', async () => {
    delete process.env.FEATURE_CODE_MODE_PTC;
    const tool = new CodeRunnerTool();
    expect(tool.description).toContain('__liriRuntime');
    expect(tool.description).not.toContain('PTC：');
  });
});
