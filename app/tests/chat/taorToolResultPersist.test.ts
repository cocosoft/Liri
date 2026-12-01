/**
 * TAOR 工具结果持久化：失败归因必须落盘（2026-12-01）。
 *
 * 真机 `session_mx433mdt40288b9d5b`：`bash` 安全拦截 / 级联跳过在 TAOR 路径被记成
 * `isError:false / toolResultState=success` —— 根因是 `buildTAORContext().persistMessage`
 * 对 role='tool' **硬编码 `error: undefined`**。本用例锁住：失败元数据必须透传到
 * `createToolResultMessage`（否则误调用率、熔断分型、UI 全部失真）。
 */
import { describe, expect, it } from 'bun:test';
import { buildTAORContext } from '../../src/chat/manager/taorContext';
import type { TaorContextDeps } from '../../src/chat/manager/taorContext';

interface Captured {
  toolResult: {
    toolCallId: string;
    toolName: string;
    result: unknown;
    error?: string;
    failureKind?: string;
  };
}

function makeContext(captured: Captured[]) {
  const deps = {
    getToolInteraction: () => undefined,
    pendingInteractions: new Map(),
    getClientForModel: () => ({
      sendMessage: async () => ({ content: '' }),
    }),
    executeTool: async () => ({ toolCallId: 'noop' }),
    createToolResultMessage: (toolResult: Captured['toolResult']) => {
      captured.push({ toolResult });
      return { id: 'msg-tool' };
    },
    createAssistantMessage: () => ({ id: 'msg-assistant' }),
    addAndPersistMessage: () => undefined,
    appendStreamEvent: async () => ({ ok: true }),
    flushPendingPersists: async () => undefined,
  } as unknown as TaorContextDeps;
  return buildTAORContext('session-test', [], undefined, deps);
}

describe('TAOR tool 结果持久化：失败归因', () => {
  it('失败元数据（isError/error/failureKind/toolName）透传到 createToolResultMessage', () => {
    const captured: Captured[] = [];
    const ctx = makeContext(captured);
    ctx.persistMessage('session-test', '{"ok":false}', 'tool', 'call_1', {
      isError: true,
      error: '安全检查: 检测到危险命令模式',
      failureKind: 'safety_blocked',
      toolName: 'bash',
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.toolResult).toMatchObject({
      toolCallId: 'call_1',
      toolName: 'bash',
      result: '{"ok":false}',
      error: '安全检查: 检测到危险命令模式',
      failureKind: 'safety_blocked',
    });
  });

  it('成功结果不伪造 error/failureKind', () => {
    const captured: Captured[] = [];
    const ctx = makeContext(captured);
    ctx.persistMessage('session-test', 'ok', 'tool', 'call_2');

    expect(captured[0]!.toolResult).toMatchObject({
      toolCallId: 'call_2',
      toolName: '',
      result: 'ok',
    });
    expect(captured[0]!.toolResult.error).toBeUndefined();
    expect(captured[0]!.toolResult.failureKind).toBeUndefined();
  });
});
