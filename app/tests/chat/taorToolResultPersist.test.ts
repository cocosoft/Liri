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
  /** P2：createToolResultMessage 的 options.metadata（计划归属等） */
  metadata?: Record<string, unknown>;
}

function makeContext(
  captured: Captured[],
  getRunningStep?: (sessionId: string) => {
    planId: string;
    stepId: string;
  } | null,
  assistantMessages: Array<{ metadata?: Record<string, unknown> }> = []
) {
  const deps = {
    getToolInteraction: () => undefined,
    pendingInteractions: new Map(),
    getClientForModel: () => ({
      sendMessage: async () => ({ content: '' }),
    }),
    executeTool: async () => ({ toolCallId: 'noop' }),
    createToolResultMessage: (
      toolResult: Captured['toolResult'],
      opts?: { metadata?: Record<string, unknown> }
    ) => {
      captured.push({ toolResult, metadata: opts?.metadata });
      return { id: 'msg-tool' };
    },
    createAssistantMessage: (
      _content: string,
      opts?: { metadata?: Record<string, unknown> }
    ) => {
      assistantMessages.push({ metadata: opts?.metadata });
      return { id: 'msg-assistant' };
    },
    addAndPersistMessage: () => undefined,
    appendStreamEvent: async () => ({ ok: true }),
    flushPendingPersists: async () => undefined,
    ...(getRunningStep ? { getRunningStep } : {}),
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

  it('计划步骤消息带 planId/stepId/isTaskMessage（assistant + tool）', () => {
    const captured: Captured[] = [];
    const assistants: Array<{ metadata?: Record<string, unknown> }> = [];
    const ctx = makeContext(
      captured,
      () => ({ planId: 'plan_1', stepId: 'step_2' }),
      assistants
    );

    ctx.persistMessage('session-test', '步骤正文', 'assistant', undefined, {
      toolName: 'file_read',
    });
    expect(assistants[0]?.metadata).toMatchObject({
      planId: 'plan_1',
      stepId: 'step_2',
      isTaskMessage: true,
    });

    ctx.persistMessage('session-test', 'ok', 'tool', 'call_3', {
      toolName: 'bash',
    });
    expect(captured[0]?.metadata).toMatchObject({
      planId: 'plan_1',
      stepId: 'step_2',
      isTaskMessage: true,
      toolName: 'bash',
    });
  });
});
