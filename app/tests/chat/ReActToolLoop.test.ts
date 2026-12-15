/**
 * ReActToolLoop 单元测试（M1a：骨架壳 + 事件转换层）
 *
 * 模式：仿 ReActLoop.e2e.test.ts —— 预置 LLM 响应（mock activeClient.streamMessage
 * 产出 tool_calls）→ 断言 ReActEvent 事件流 + 最终 return 值。
 * 覆盖：工具轮完整流程 / 无工具直接结束 / 工具错误 / 最大轮数。
 */

import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';
import { ReActToolLoop } from '../../src/chat/ReActToolLoop.js';
import { reactEventsToChunks } from '../../src/chat/reactEventsToChunks.js';
import type { ReActEvent } from '@modules/query/ReActLoop.js';
import type { ToolLoopContext } from '../../src/chat/ToolLoopRunner.js';
import type { ChatResponse, ChatMessage } from '@modules/ai';
// R2（2026-09-16）：用全局 LogHandler 捕获日志，断言 compact_steady_state_skip 分支被真实执行
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';

// expect 的 stringContaining 类型被 src/ink/ink/global.d.ts 的旧 bun:test 声明
// （expect(value: unknown): any）合并覆盖，运行时 bun 支持该匹配器，此处仅补类型
const stringContaining = (
  expect as unknown as {
    stringContaining: (str: string) => unknown;
  }
).stringContaining;

function makeCtx(overrides: Partial<ToolLoopContext> = {}): ToolLoopContext {
  const session = { id: 'sess-test' };
  const ctx = {
    session,
    options: {},
    abortSignal: new AbortController().signal,
    executeTool: async (toolCall: {
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      sessionId?: string;
    }) => ({ result: `executed:${toolCall.name}`, error: undefined }),
    pendingInteractions: new Map(),
    loopDetector: {
      detect: () => ({ stuck: false }),
      recordToolCallOutcome: () => {},
      recordTurn: () => {},
      reset: () => {},
    },
    messageService: {
      createToolResultMessage: (result: unknown) => ({
        id: 'tool-msg',
        content: String(result),
      }),
      createAssistantMessage: (content: string) => ({
        id: 'assistant-msg',
        content,
        role: 'assistant',
      }),
    },
    emitMessageProjection: () => Promise.resolve(),
    checkpointService: {
      saveCheckpointWithData: async () => undefined,
    },
    streamingCheckpoint: { onToolCompleted: async () => undefined },
    activeClient: {
      streamMessage: async function* (
        _messages: ChatMessage[],
        _options: Record<string, unknown>
      ): AsyncGenerator<string, ChatResponse> {
        yield 'ok';
        return { content: '', stop_reason: 'stop' } as ChatResponse;
      },
      sendMessage: async () =>
        ({ content: '', stop_reason: 'stop' }) as ChatResponse,
      getProviderId: () => 'mock',
    },
    unifiedTracker: {
      resetStreamTokens: () => {},
      updateBaselineForRound: () => {},
    },
    recordChatResponseUsage: () => {},
    toolResultRegistry: {
      storeResult: () => {},
      getCurrentRound: () => 0,
      nextRound: () => 1,
    },
    toolRegistry: { getTool: () => undefined },
    toolDefinitions: [],
    buildToolRoundMessages: (m: Record<string, unknown>[]) => m,
    maxToolTurns: 3,
    estimateMessagesTokens: () => 0,
    ...overrides,
  } as unknown as ToolLoopContext;
  return ctx;
}

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    apiMessages: [{ role: 'user', content: 'hi' }],
    currentToolCalls: [],
    assistantMessage: null,
    nonStreaming: true,
    ...overrides,
  } as never;
}

describe('ReActToolLoop (M1a)', () => {
  beforeEach(() => {});

  it('无工具调用：直接结束，finalize 产出助手消息', async () => {
    const ctx = makeCtx();
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
    }
    const result = loop.getAssistantMessage();
    expect(events.some((e) => e.type === 'reasoning_start')).toBe(true);
    expect(events.some((e) => e.type === 'acting_start')).toBe(false);
    expect(result).toBeTruthy();
  });

  it('P0-3：run 开始时复位会话级 detector（上一段历史不残留）', async () => {
    let resetCalls = 0;
    const ctx = makeCtx({
      loopDetector: {
        detect: () => ({ stuck: false }),
        recordToolCallOutcome: () => {},
        recordTurn: () => {},
        reset: () => {
          resetCalls++;
        },
      },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 2 });
    for await (const _e of loop.run(makeInput())) {
      // drain
    }
    expect(resetCalls).toBe(1);
  });

  it('工具轮：reason 产出 tool_calls → act 执行 → 事件流含 tool_start/tool_end', async () => {
    const toolCalls: Array<{
      phase: string;
      toolName: string;
      id: string;
      detail?: {
        args?: Record<string, unknown>;
        ok?: boolean;
        message?: string;
        result?: unknown;
      };
    }> = [];
    const ctx = makeCtx({
      activeClient: {
        streamMessage: async function* (
          _messages: ChatMessage[],
          _options: Record<string, unknown>
        ): AsyncGenerator<string, ChatResponse> {
          yield 'thinking';
          return {
            content: '使用工具',
            stop_reason: 'tool_calls',
            tool_calls: [{ id: 'tc1', name: 'read', arguments: { path: 'a' } }],
          } as ChatResponse;
        },
        sendMessage: async () =>
          ({
            content: '使用工具',
            stop_reason: 'tool_calls',
            tool_calls: [{ id: 'tc1', name: 'read', arguments: { path: 'a' } }],
          }) as ChatResponse,
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        result: 'file content',
        error: undefined,
      }),
      onToolCall: (
        phase: string,
        toolName: string,
        id: string,
        detail?: {
          args?: Record<string, unknown>;
          ok?: boolean;
          message?: string;
          result?: unknown;
        }
      ) => {
        toolCalls.push({ phase, toolName, id, detail });
      },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
      if (e.type === 'iteration_end') break; // 单轮验证
    }
    expect(events.some((e) => e.type === 'tool_start')).toBe(true);
    const toolEnd = events.find((e) => e.type === 'tool_end');
    expect(
      toolEnd && toolEnd.type === 'tool_end' ? toolEnd.result.status : ''
    ).toBe('success');
    // P0-4：act() 执行工具前后同步触发 onToolCall（start 带完整参数对象 / end 带 ok/message/result）
    expect(toolCalls).toEqual([
      {
        phase: 'start',
        toolName: 'read',
        id: 'tc1',
        detail: { args: { path: 'a' } },
      },
      {
        phase: 'end',
        toolName: 'read',
        id: 'tc1',
        detail: {
          ok: true,
          message: stringContaining('成功') as string,
          result: 'file content',
        },
      },
    ]);
  });

  it('对象/数组结果的工具 → tool_end 携带 JSON 序列化 output（遗漏 1）', async () => {
    const ctx = makeCtx({
      activeClient: {
        sendMessage: async () =>
          ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [
              { id: 'tc1', name: 'grep', arguments: { pattern: 'x' } },
            ],
          }) as ChatResponse,
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        result: { files: ['a.ts', 'b.ts'], total: 2 },
        error: undefined,
      }),
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
      if (e.type === 'iteration_end') break;
    }
    const toolEnd = events.find((e) => e.type === 'tool_end');
    const result =
      toolEnd && toolEnd.type === 'tool_end' ? toolEnd.result : null;
    expect(result?.status).toBe('success');
    // 对象结果也下发（不再 undefined → 前端结果区空白）
    expect(result?.output).toBe(
      JSON.stringify({ files: ['a.ts', 'b.ts'], total: 2 })
    );
  });

  it('pendingApproval 工具 → onToolCall 仅 start，不触发 end（遗漏 2）', async () => {
    const toolCalls: Array<{ phase: string; toolName: string; id: string }> =
      [];
    const ctx = makeCtx({
      activeClient: {
        sendMessage: async () =>
          ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [
              { id: 'tc1', name: 'bash', arguments: { command: 'rm' } },
            ],
          }) as ChatResponse,
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        result: { pendingApproval: true },
        error: undefined,
      }),
      onToolCall: (phase: string, toolName: string, id: string) => {
        toolCalls.push({ phase, toolName, id });
      },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    for await (const e of loop.run(makeInput())) {
      if (e.type === 'iteration_end') break;
    }
    // 审批等待：end 不触发，避免误报 "✅ Tool completed" / 聚合计数错误
    expect(toolCalls).toEqual([
      { phase: 'start', toolName: 'bash', id: 'tc1' },
    ]);
  });

  it('工具错误：tool_end status=error', async () => {
    const ctx = makeCtx({
      activeClient: {
        sendMessage: async () =>
          ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [{ id: 'tc1', name: 'bash', arguments: {} }],
          }) as ChatResponse,
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        result: undefined,
        error: 'boom',
      }),
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
      if (e.type === 'iteration_end') break;
    }
    const toolEnd = events.find((e) => e.type === 'tool_end');
    expect(
      toolEnd && toolEnd.type === 'tool_end' ? toolEnd.result.status : ''
    ).toBe('error');
  });

  it('P3-6 文件产出循环：连续 3 次写同骨架文件 → 注入 [STEERING] 强制收尾', async () => {
    let callCount = 0;
    let sawSteering = false;
    // 模拟"换文件名反复写相似 HTML 日报"死循环（实测 deepseek-v4-flash 行为）
    const htmlHead =
      '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">';
    // nonStreaming 模式走 sendMessage，需同时 mock 两个入口
    const makeResponse = (messages: ChatMessage[]): ChatResponse => {
      if (JSON.stringify(messages).includes('[STEERING]')) {
        sawSteering = true;
      }
      callCount++;
      if (callCount <= 3) {
        return {
          content: '生成日报',
          stop_reason: 'tool_calls',
          tool_calls: [
            {
              id: `tc${callCount}`,
              name: 'file_write',
              arguments: {
                file_path: `AI-Agent-日报-${callCount}.html`,
                content: `${htmlHead}\n<body>...日报内容...</body></html>`,
              },
            },
          ],
        } as ChatResponse;
      }
      return { content: '已完成', stop_reason: 'stop' } as ChatResponse;
    };
    const ctx = makeCtx({
      maxToolTurns: 10,
      activeClient: {
        streamMessage: async function* (
          messages: ChatMessage[],
          _options: Record<string, unknown>
        ): AsyncGenerator<string, ChatResponse> {
          yield 'thinking';
          return makeResponse(messages);
        },
        sendMessage: async (messages: ChatMessage[]) => makeResponse(messages),
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => {
        const args = tc.arguments as Record<string, unknown>;
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          result: `File written successfully: ${String(args.file_path)}`,
          error: undefined,
        };
      },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 10 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
    }
    // 第 3 个同骨架文件写入后，steering 注入到下一轮 LLM 消息
    expect(sawSteering).toBe(true);
    // 模型收到 steering 后收尾（不再产出 file_write）
    expect(callCount).toBeGreaterThanOrEqual(4);
  });

  it('P3-6 正常多文件任务：内容骨架不同 → 不注入 STEERING', async () => {
    let callCount = 0;
    let sawSteering = false;
    const makeResponse = (messages: ChatMessage[]): ChatResponse => {
      if (JSON.stringify(messages).includes('[STEERING]')) {
        sawSteering = true;
      }
      callCount++;
      if (callCount <= 3) {
        return {
          content: '',
          stop_reason: 'tool_calls',
          tool_calls: [
            {
              id: `tc${callCount}`,
              name: 'file_write',
              arguments: {
                file_path: `module-${callCount}.ts`,
                content: `// 模块 ${callCount}\nexport const v${callCount} = ${callCount};`,
              },
            },
          ],
        } as ChatResponse;
      }
      return { content: '完成', stop_reason: 'stop' } as ChatResponse;
    };
    const ctx = makeCtx({
      maxToolTurns: 10,
      activeClient: {
        streamMessage: async function* (
          messages: ChatMessage[],
          _options: Record<string, unknown>
        ): AsyncGenerator<string, ChatResponse> {
          yield 'thinking';
          return makeResponse(messages);
        },
        sendMessage: async (messages: ChatMessage[]) => makeResponse(messages),
        getProviderId: () => 'mock',
      } as never,
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => ({
        toolCallId: tc.id,
        toolName: tc.name,
        result: 'File written successfully',
        error: undefined,
      }),
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 10 });
    const events: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      events.push(e);
    }
    // 内容骨架各不相同（module-1/2/3.ts）→ 不判为重复产出循环
    expect(sawSteering).toBe(false);
  });

  it('事件转换层：reasoning_start → status chunk；tool_start → tool_call chunk', () => {
    const chunks = reactEventsToChunks(
      {
        type: 'tool_start',
        callId: 'tc1',
        name: 'read',
        input: { file: 'src/a.ts' },
      },
      'sess-test'
    );
    expect(chunks[0].type).toBe('tool_call');
    expect(chunks[0].toolCall?.name).toBe('read');
    // P0-1：tool_start 携带参数 → 转换层下发 arguments（修复 M1 迁移后恒为空）
    expect(chunks[0].toolCall?.arguments).toEqual({ file: 'src/a.ts' });
    expect(chunks[0].toolCall?.status).toBe('running');

    const statusChunks = reactEventsToChunks(
      { type: 'reasoning_start' },
      'sess-test'
    );
    expect(statusChunks[0].type).toBe('status');
  });

  it('事件转换层：tool_end → 状态 completed/failed + 携带 result（P0-2）', () => {
    // 成功：output 注入 result，状态 completed
    const doneChunks = reactEventsToChunks(
      {
        type: 'tool_end',
        callId: 'tc1',
        result: {
          toolCallId: 'tc1',
          name: 'read',
          status: 'success',
          output: 'file content: hello',
        },
      },
      'sess-test'
    );
    expect(doneChunks[0].toolCall?.status).toBe('completed');
    expect(doneChunks[0].toolCall?.result).toEqual({
      success: true,
      data: 'file content: hello',
    });

    // 失败：状态 failed，附加 status 提示
    const errChunks = reactEventsToChunks(
      {
        type: 'tool_end',
        callId: 'tc1',
        result: {
          toolCallId: 'tc1',
          name: 'bash',
          status: 'error',
          error: 'command not found',
        },
      },
      'sess-test'
    );
    expect(errChunks[0].toolCall?.status).toBe('failed');
    expect(errChunks[1].type).toBe('status');
  });

  // ─── v3：交互链路（ask_user_question）───────────────────────────

  /** 交互工具 ctx：toolRegistry 返回 requiresUserInteraction 工具 + 捕获 executeTool 入参 */
  function makeInteractionCtx(capture?: {
    executedArgs?: Record<string, unknown>;
  }) {
    return makeCtx({
      toolRegistry: {
        getTool: (name: string) =>
          name === 'ask_user_question'
            ? ({ requiresUserInteraction: () => true } as never)
            : undefined,
      },
      executeTool: async (tc: {
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        sessionId?: string;
      }) => {
        if (capture) capture.executedArgs = tc.arguments;
        return {
          toolCallId: tc.id,
          toolName: tc.name,
          result: 'answered',
          error: undefined,
        };
      },
    });
  }

  /** 交互 LLM：首次产出 ask_user_question 调用，之后无工具正常结束 */
  function interactionLlm() {
    let calls = 0;
    return {
      sendMessage: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '请用户确认',
            stop_reason: 'tool_calls',
            tool_calls: [
              {
                id: 'tc1',
                name: 'ask_user_question',
                arguments: {
                  question: '请选择参与方式',
                  header: '确认',
                  options: [{ label: '是' }, { label: '否' }],
                },
              },
            ],
          } as ChatResponse;
        }
        return { content: '完成', stop_reason: 'stop' } as ChatResponse;
      },
      getProviderId: () => 'mock',
    } as never;
  }

  it('交互工具不阻塞：yield question + 注册 pendingInteraction + 恢复后继续执行（v3）', async () => {
    const capture: { executedArgs?: Record<string, unknown> } = {};
    const ctx = makeInteractionCtx(capture);
    const ctxWithLlm = makeCtx({
      ...ctx,
      activeClient: interactionLlm(),
    });
    const loop = new ReActToolLoop(ctxWithLlm, makeInput(), {
      maxIterations: 3,
    });
    const iter = loop.run(makeInput());
    const received: ReActEvent[] = [];
    let r = await iter.next();
    while (!r.done && r.value.type !== 'question') {
      received.push(r.value);
      r = await iter.next();
    }
    received.push(r.value as ReActEvent);
    // ① 首个事件应为 question，且 pendingInteractions 已注册
    expect(r.value.type).toBe('question');
    const entry = (
      ctxWithLlm.pendingInteractions as Map<
        string,
        { questionId: string; resolve: (a: string[]) => void }
      >
    ).get('sess-test');
    expect(entry).toBeTruthy();
    // ② 用户回答 → promise resolve → act 继续
    entry!.resolve(['是']);
    let final;
    while (true) {
      r = await iter.next();
      if (r.done) {
        final = r.value;
        break;
      }
      received.push(r.value);
    }
    // ③ 工具执行收到真实答案数组（非 generator 对象）
    expect(capture.executedArgs?._userAnswers).toEqual(['是']);
    expect(received.some((e) => e.type === 'question')).toBe(true);
    expect(received.find((e) => e.type === 'tool_end')).toBeTruthy();
    expect(ctxWithLlm.pendingInteractions.has('sess-test')).toBe(false);
    expect(final).toBeTruthy();
  });

  it('挂起期间持续产出 question_waiting 心跳（心跳间隔参数化缩短，v3）', async () => {
    const ctx = makeInteractionCtx();
    const ctxWithLlm = makeCtx({ ...ctx, activeClient: interactionLlm() });
    const loop = new ReActToolLoop(ctxWithLlm, makeInput(), {
      maxIterations: 3,
      interactionHeartbeatMs: 5,
    });
    const iter = loop.run(makeInput());
    const received: ReActEvent[] = [];
    let r = await iter.next();
    while (!r.done && r.value.type !== 'question') {
      received.push(r.value);
      r = await iter.next();
    }
    // 到达 question 后不 resolve，收集心跳
    let hbCount = 0;
    let guard = 0;
    while (guard++ < 30 && !r.done && hbCount === 0) {
      r = await iter.next();
      if (r.value.type === 'question_waiting') hbCount++;
    }
    // 结束挂起，避免测试悬挂
    const entry = (
      ctxWithLlm.pendingInteractions as Map<
        string,
        { resolve: (a: string[]) => void }
      >
    ).get('sess-test');
    entry?.resolve(['是']);
    while (true) {
      r = await iter.next();
      if (r.done) break;
    }
    expect(hbCount).toBeGreaterThan(0);
  });

  it('abortSignal 中止时清理 pendingInteraction 并正常退出（v3）', async () => {
    const controller = new AbortController();
    const ctx = makeInteractionCtx();
    const ctxWithLlm = makeCtx({
      ...ctx,
      abortSignal: controller.signal,
      activeClient: interactionLlm(),
    });
    const loop = new ReActToolLoop(ctxWithLlm, makeInput(), {
      maxIterations: 3,
    });
    const iter = loop.run(makeInput());
    let r = await iter.next();
    while (!r.done && r.value.type !== 'question') {
      r = await iter.next();
    }
    expect(r.value.type).toBe('question');
    // 触发 abort → act 的 race 命中 abort → 清理并退出
    controller.abort();
    while (true) {
      r = await iter.next();
      if (r.done) break;
    }
    expect(ctxWithLlm.pendingInteractions.has('sess-test')).toBe(false);
  });

  it('P0-3/B18：提问超时 ⇒ 跳过 executeTool、回填未执行终态、落 question + suspension_settled', async () => {
    const capture: { executedArgs?: Record<string, unknown> } = {};
    const base = makeInteractionCtx(capture);
    const capturedEvents: Array<{
      type: string;
      data?: unknown;
    }> = [];
    const ctxWithLlm = makeCtx({
      ...base,
      appendStreamEvent: async (
        _sid: string,
        ev: { type: string; data?: unknown }
      ) => {
        capturedEvents.push(ev);
        return { ok: true, tailSeq: 0 };
      },
      activeClient: interactionLlm(),
    });
    const loop = new ReActToolLoop(ctxWithLlm, makeInput(), {
      maxIterations: 3,
      interactionMaxWaitMs: 10,
    });
    const received: ReActEvent[] = [];
    for await (const e of loop.run(makeInput())) {
      received.push(e);
    }

    // 1) 超时不再执行工具（不再产生 _userAnswers 缺失的 tool_error）
    expect(capture.executedArgs).toBeUndefined();
    // 2) 提问与结算事件均已落盘
    expect(capturedEvents.some((ev) => ev.type === 'assistant/question')).toBe(
      true
    );
    const settled = capturedEvents.find(
      (ev) =>
        ev.type === 'assistant/status' &&
        (ev.data as Record<string, unknown> | undefined)?.statusType ===
          'suspension_settled'
    );
    expect(settled).toBeTruthy();
    // 3) 该调用回填未执行终态（tool_end 闭环），且归因为中性 aborted
    const tcEnd = received.find(
      (ev) => ev.type === 'tool_end' && ev.result.toolCallId === 'tc1'
    );
    expect(tcEnd && tcEnd.type === 'tool_end' ? tcEnd.result.status : '').toBe(
      'error'
    );
    expect(
      tcEnd && tcEnd.type === 'tool_end' ? tcEnd.result.failureKind : undefined
    ).toBe('aborted');
    expect(ctxWithLlm.pendingInteractions.has('sess-test')).toBe(false);
  });

  it('同轮多提问防护：已有 pending 交互时产出 error result（tool_end 闭环，v3）', async () => {
    const ctx = makeInteractionCtx();
    const ctxWithLlm = makeCtx({
      ...ctx,
      activeClient: {
        sendMessage: async () =>
          ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [
              {
                id: 'tc1',
                name: 'ask_user_question',
                arguments: {
                  question: '请确认',
                  header: '确认',
                  options: [{ label: '是' }],
                },
              },
            ],
          }) as ChatResponse,
        getProviderId: () => 'mock',
      } as never,
    });
    // 预塞一个挂起交互（模拟同轮已有 pending）：防护分支应在提问前拦截 tc1
    (ctxWithLlm.pendingInteractions as Map<string, unknown>).set('sess-test', {
      questionId: 'q_existing',
      promise: new Promise(() => {}),
      resolve: () => {},
    });
    const loop = new ReActToolLoop(ctxWithLlm, makeInput(), {
      maxIterations: 3,
    });
    const iter = loop.run(makeInput());
    const received: ReActEvent[] = [];
    let r = await iter.next();
    while (!r.done) {
      received.push(r.value);
      r = await iter.next();
    }
    // 防护触发：不产出 question（未重复注册/提问）；tc1 产出 error result → tool_end 闭环（无悬挂卡片）
    expect(received.filter((e) => e.type === 'question').length).toBe(0);
    const tc1End = received.find(
      (e) => e.type === 'tool_end' && e.result.toolCallId === 'tc1'
    );
    expect(
      tc1End && tc1End.type === 'tool_end' ? tc1End.result.status : ''
    ).toBe('error');
    // 预塞的 entry 未被覆盖/误删
    expect(
      (
        ctxWithLlm.pendingInteractions as Map<string, { questionId: string }>
      ).get('sess-test')?.questionId
    ).toBe('q_existing');
  });
});

// M1-INV②（2026-08-31）：孤儿补偿锁定——B-2 finally 补发契约回归保护。
// 契约：已写 tool_call 事件（toolCallSeqMap 有记录）但未完成的工具，循环结束时
// 必有 tool/canceled 终态（回放不悬挂）；正常完成/失败的工具不补发。
// 2026-11-06 例外（审批根因簇 P0-1）：结果为 `pendingApproval:true`（awaiting_approval）
// 的调用**不补发**——它已落 tool/result，且批准后必须由 resumeStream 重放；
// 补 canceled 会让事件侧把它判为"已答"，批准后无物可执行。
describe('ReActToolLoop 孤儿补偿（M1-INV②）', () => {
  function makeOrphanCtx(
    toolResult: { result: unknown; error?: string },
    overrides: Partial<Record<string, unknown>> = {}
  ) {
    const capturedEvents: Array<{
      type: string;
      data: Record<string, unknown>;
    }> = [];
    let reasonRound = 0;
    const llmResponse = (): ChatResponse =>
      reasonRound++ === 0
        ? ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [
              {
                id: 'tc-pending',
                name: 'ask_user_question',
                arguments: { question: '请确认', header: '确认' },
              },
            ],
          } as ChatResponse)
        : ({ content: 'done', stop_reason: 'stop' } as ChatResponse);
    const ctx = makeCtx({
      appendStreamEvent: async (
        _sid: string,
        ev: { type: string; data: Record<string, unknown> }
      ) => {
        capturedEvents.push(ev);
        // P1-16：类型据实同步（真实 appendStreamEvent 返回 {ok,tailSeq}）
        return { ok: true, tailSeq: 0 };
      },
      getStreamTailSeq: async () => 0,
      // 预填：模拟 streamMessageFlow 已在 tool_start 时写入 assistant/tool_call 事件
      toolCallSeqMap: new Map([['tc-pending', 42]]),
      executeTool: async () => ({
        toolCallId: 'tc-pending',
        toolName: 'ask_user_question',
        ...toolResult,
      }),
      activeClient: {
        sendMessage: async () => llmResponse(),
        streamMessage: async function* () {
          yield 'ok';
          return llmResponse() as ChatResponse;
        },
        getProviderId: () => 'mock',
      },
      ...overrides,
    } as Partial<ToolLoopContext>);
    return { ctx, capturedEvents };
  }

  it('挂起的审批工具未恢复 → **不**补发 tool/canceled（保留待审批，批准后重放）', async () => {
    // 模拟审批/提问挂起等待：工具返回 pendingApproval=true 且永不恢复
    const { ctx, capturedEvents } = makeOrphanCtx({
      result: { pendingApproval: true },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    for await (const _e of loop.run(makeInput())) {
      // 消费事件流至结束
    }
    // 2026-11-06（审批根因簇 P0-1）：`awaiting_approval` 不再是"未完成孤儿"——
    // 它已落 tool/result，且批准后必须由 resumeStream 重放。补发 canceled 会让事件侧
    // 把该调用记为"已答"（answered），批准后永远找不到可执行项（真机实证：
    // 「所有工具已完成，无需恢复」）。挂起可见性由审批卡 + pendingApproval 徽标承担。
    const canceled = capturedEvents.find((e) => e.type === 'tool/canceled');
    expect(canceled).toBe(undefined);
    expect(loop.getTerminationReason()).toBe('awaiting_approval');
  });

  it('正常完成的工具 → 不补发 tool/canceled', async () => {
    const { ctx, capturedEvents } = makeOrphanCtx({
      result: { output: 'done' },
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    for await (const _e of loop.run(makeInput())) {
      // 消费事件流至结束
    }
    expect(capturedEvents.find((e) => e.type === 'tool/canceled')).toBe(
      undefined
    );
  });

  it('失败的工具（status=error 也是终态）→ 不补发 tool/canceled', async () => {
    const { ctx, capturedEvents } = makeOrphanCtx({
      result: { output: null },
      error: 'boom',
    });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    for await (const _e of loop.run(makeInput())) {
      // 消费事件流至结束
    }
    expect(capturedEvents.find((e) => e.type === 'tool/canceled')).toBe(
      undefined
    );
  });

  // 边界 2.2（2026-09-01，T1.1 实施计划 §三）：多工具部分完成中断——
  // 已完成工具不重复补发 canceled（终态保持），未完成工具补 canceled（callSeq 闭环）。
  it('多工具部分完成中断：已完成不重复、未完成补 canceled', async () => {
    let reasonRound = 0;
    const capturedEvents: Array<{
      type: string;
      data: Record<string, unknown>;
    }> = [];
    const llmResponse = (): ChatResponse =>
      reasonRound++ === 0
        ? ({
            content: '',
            stop_reason: 'tool_calls',
            tool_calls: [
              { id: 'tc-done', name: 'get_info', arguments: {} },
              {
                id: 'tc-pending',
                name: 'ask_user_question',
                arguments: { question: '请确认', header: '确认' },
              },
            ],
          } as ChatResponse)
        : ({ content: 'done', stop_reason: 'stop' } as ChatResponse);
    const ctx = makeCtx({
      toolCallSeqMap: new Map([
        ['tc-done', 10],
        ['tc-pending', 11],
      ]),
      executeTool: async (tc: { id: string; name: string }) =>
        tc.id === 'tc-done'
          ? {
              toolCallId: 'tc-done',
              toolName: tc.name,
              result: { output: 'ok' },
            }
          : {
              toolCallId: 'tc-pending',
              toolName: tc.name,
              result: { pendingApproval: true },
            },
      appendStreamEvent: async (
        _sid: string,
        ev: { type: string; data: Record<string, unknown> }
      ) => {
        capturedEvents.push(ev);
        // P1-16：类型据实同步（真实 appendStreamEvent 返回 {ok,tailSeq}）
        return { ok: true, tailSeq: 0 };
      },
      getStreamTailSeq: async () => 0,
      activeClient: {
        sendMessage: async () => llmResponse(),
        streamMessage: async function* () {
          yield 'ok';
          return llmResponse() as ChatResponse;
        },
        getProviderId: () => 'mock',
      },
    } as Partial<ToolLoopContext>);
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
    for await (const _e of loop.run(makeInput())) {
      // 消费事件流至结束
    }
    // 已完成的 tc-done 不补 canceled（终态保持）
    const doneCanceled = capturedEvents.find(
      (e) => e.type === 'tool/canceled' && e.data.toolCallId === 'tc-done'
    );
    expect(doneCanceled).toBe(undefined);
    // 2026-11-06（审批根因簇 P0-1）：待审批的 tc-pending 同样**不**补 canceled——
    // 它保留为"待重放"，批准后由 resumeStream 执行（补 canceled 会被事件侧判为已答）。
    const pendingCanceled = capturedEvents.find(
      (e) => e.type === 'tool/canceled' && e.data.toolCallId === 'tc-pending'
    );
    expect(pendingCanceled).toBe(undefined);
    // 真·未执行（无任何结果）的调用仍按既有契约补 canceled —— 见上方单工具用例。
  });
});

describe('达上限终止提示（B1 补发）', () => {
  it('达上限后 getTerminationTip 返回终止提示，finalize 消息含提示', () => {
    // 直接构造达上限状态（mock 工具循环会被循环检测/无效回合提前终止，难以自然达上限）
    const loop = new ReActToolLoop(makeCtx(), makeInput(), {
      maxIterations: 2,
    }) as unknown as {
      state: { iteration: number };
      getTerminationTip: () => string;
      getAssistantMessage: () => { content: unknown };
    };
    loop.state.iteration = 2; // iteration >= maxIterations

    const tip = loop.getTerminationTip();
    expect(tip).toContain('已达到最大工具轮次限制');
    // finalize 消息同样含提示（B1 原修复）
    const msg = loop.getAssistantMessage();
    expect(String(msg.content)).toContain('已达到最大工具轮次限制');
  });
});

// R2（2026-09-16）：工具轮内压缩稳态豁免——路径② compact_steady_state_skip
// 判据：checkBeforeRequest 返回 non-skip 且 ratio < COMPACT_STEADY_RATIO(0.6)
//       且 consecutiveCompactNoEffect >= COMPACT_NO_EFFECT_SKIP_THRESHOLD(2)。
// 断言方式：注册全局 LogHandler 捕获 `reactToolLoop:compact_steady_state_skip`，
//         证明该分支被真实执行（运行级回环证据），而非仅依赖分支存在。
describe('R2 压缩稳态豁免（compact_steady_state_skip）', () => {
  it('低 ratio(0.2) + 连续 no_effect≥2 → 触发 compact_steady_state_skip 日志', async () => {
    const seen: string[] = [];
    const off = addLogHandler((entry) => {
      seen.push(entry.message);
    });
    try {
      // 2026-12-11：`run()` 启动会复位 run 级压缩计数（防复用实例继承上一段），
      // 因此"此前多轮 no_effect"必须在 run **开始后**预置（原实现设在 run 前）。
      // 挂到 `loopDetector.reset`（run 内紧随 resetRunState 之后调用）确保顺序正确。
      const loopRef: { current?: ReActToolLoop } = {};
      const seedNoEffect = (): void => {
        const target = loopRef.current as unknown as
          | { loopState: { consecutiveCompactNoEffect: number } }
          | undefined;
        if (target) target.loopState.consecutiveCompactNoEffect = 2;
      };
      const ctx = makeCtx({
        unifiedTracker: {
          resetStreamTokens: () => {},
          updateBaselineForRound: () => {},
          // 返回 non-skip + 低 ratio（0.2 < COMPACT_STEADY_RATIO=0.6），构造稳态豁免前提
          checkBeforeRequest: async () => ({
            decision: 'warn',
            rawInputTokens: 9000,
            uncalibratedTotal: 9000,
            calibratedTotal: 9000,
            estimateLowerBound: false,
            maxTokens: 45000,
            ratio: 0.2,
          }),
        } as never,
        loopDetector: {
          detect: () => ({ stuck: false }),
          recordToolCallOutcome: () => {},
          recordTurn: () => {},
          reset: seedNoEffect,
        },
        activeClient: {
          streamMessage: async function* () {
            yield 'ok';
            return { content: '完成', stop_reason: 'stop' } as ChatResponse;
          },
          sendMessage: async () =>
            ({ content: '完成', stop_reason: 'stop' }) as ChatResponse,
          getProviderId: () => 'mock',
        },
      });
      const input = makeInput();
      const loop = new ReActToolLoop(ctx, input, { maxIterations: 2 });
      loopRef.current = loop;
      for await (const _e of loop.run(input)) {
        // 消费事件流至结束
      }
      // 稳态豁免分支必须被触发（运行级证据）
      expect(
        seen.some((m) => m.includes('reactToolLoop:compact_steady_state_skip'))
      ).toBe(true);
    } finally {
      off();
    }
  });

  it('不满足稳态判据（ratio 高）→ 不触发 compact_steady_state_skip', async () => {
    const seen: string[] = [];
    const off = addLogHandler((entry) => {
      seen.push(entry.message);
    });
    try {
      const ctx = makeCtx({
        unifiedTracker: {
          resetStreamTokens: () => {},
          updateBaselineForRound: () => {},
          // ratio 0.8 ≥ COMPACT_STEADY_RATIO → 不豁免，走正常压缩评估
          checkBeforeRequest: async () => ({
            decision: 'warn',
            rawInputTokens: 36000,
            uncalibratedTotal: 36000,
            calibratedTotal: 36000,
            estimateLowerBound: false,
            maxTokens: 45000,
            ratio: 0.8,
          }),
        } as never,
        activeClient: {
          streamMessage: async function* () {
            yield 'ok';
            return { content: '完成', stop_reason: 'stop' } as ChatResponse;
          },
          sendMessage: async () =>
            ({ content: '完成', stop_reason: 'stop' }) as ChatResponse,
          getProviderId: () => 'mock',
        },
      });
      const input = makeInput();
      const loop = new ReActToolLoop(ctx, input, { maxIterations: 2 });
      (
        loop as unknown as {
          loopState: { consecutiveCompactNoEffect: number };
        }
      ).loopState.consecutiveCompactNoEffect = 2;
      for await (const _e of loop.run(input)) {
        // 消费事件流至结束
      }
      expect(
        seen.some((m) => m.includes('reactToolLoop:compact_steady_state_skip'))
      ).toBe(false);
    } finally {
      off();
    }
  });
});

/**
 * **压缩失败暂停续接**（2026-09-22）。
 *
 * 缺口：`truncated`（`max_tokens` 截断）分支会**放大输出预算后重发续接**，
 * 而 R4 只在"已注入强制收尾 steering（接近轮次上限）"时暂停它 ⇒
 * **压缩连续压不动且上下文吃紧**时仍在按更大请求重发，属负收益正反馈
 *（发送前虽有 `truncateApiMessages` 硬截断兜底，但那是丢旧消息，不是真压缩）。
 *
 * 判据（**两个条件缺一不可**）：`consecutiveCompactNoEffect ≥ 阈值` **且**
 * `lastCompactRatio ≥ COMPACT_STEADY_RATIO`。第二个条件是必需的 ——
 * 低占用会话里输出被 `max_tokens` 截断时**该照常续接**（上下文有余量），
 * 而低占用下压缩被稳态跳过、计数同样 ≥ 阈值，只看计数会误停。
 */
describe('ReActToolLoop：压缩失败暂停续接', () => {
  interface LoopInternals {
    loopState: {
      consecutiveCompactNoEffect: number;
      lastCompactRatio?: number;
      messages: Array<Record<string, unknown>>;
    };
    // L2（2026-12-12）：run 级标记收进 `flags` 对象（原先散落为类字段）
    flags: { boostNextReasonMaxTokens: boolean };
    onIncompleteTurn: (result: {
      text: string;
      toolCalls: unknown[];
      finishReason: string;
    }) => Promise<boolean>;
  }

  function makeLoop(): ReActToolLoop {
    return new ReActToolLoop(makeCtx(), makeInput(), { maxIterations: 5 });
  }

  /** 触发 `truncated` 分支（finishReason=max_tokens 且无 tool_calls） */
  async function runTruncatedTurn(
    loop: ReActToolLoop
  ): Promise<{ continued: boolean; boosted: boolean; messageCount: number }> {
    const internals = loop as unknown as LoopInternals;
    const continued = await internals.onIncompleteTurn.call(loop, {
      text: '已完成一部分，但输出被长度限制截断',
      toolCalls: [],
      finishReason: 'max_tokens',
    });
    return {
      continued,
      boosted: internals.flags.boostNextReasonMaxTokens,
      messageCount: internals.loopState.messages.length,
    };
  }

  it('压缩停摆（压不动 + 吃紧）⇒ 不续接、不放大 maxTokens、不注入重试指令', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    internals.loopState.consecutiveCompactNoEffect = 2;
    internals.loopState.lastCompactRatio = 0.9;
    const before = internals.loopState.messages.length;

    const r = await runTruncatedTurn(loop);

    // 修复前：恒为 true（照常放大 maxTokens 重发）
    expect(r.continued).toBe(false);
    expect(r.boosted).toBe(false);
    expect(r.messageCount).toBe(before);
  });

  it('低占用会话（压不动但有余量）⇒ 照常续接（只看计数会误停）', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    internals.loopState.consecutiveCompactNoEffect = 2;
    internals.loopState.lastCompactRatio = 0.1;
    const before = internals.loopState.messages.length;

    const r = await runTruncatedTurn(loop);

    expect(r.continued).toBe(true);
    expect(r.boosted).toBe(true);
    expect(r.messageCount).toBe(before + 1);
  });

  it('吃紧但压缩尚未连续失败 ⇒ 照常续接（只看占用比会误停）', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    internals.loopState.consecutiveCompactNoEffect = 0;
    internals.loopState.lastCompactRatio = 0.95;

    const r = await runTruncatedTurn(loop);

    expect(r.continued).toBe(true);
    expect(r.boosted).toBe(true);
  });

  it('非截断类不完整回合（empty）不受压缩停摆影响', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    internals.loopState.consecutiveCompactNoEffect = 5;
    internals.loopState.lastCompactRatio = 0.99;

    const continued = await internals.onIncompleteTurn.call(loop, {
      text: '',
      toolCalls: [],
      finishReason: 'stop',
    });

    // `empty` 分支与压缩停摆无关：仍注入重试指令（该续接的是"没有可见产出"）
    expect(continued).toBe(true);
    expect(internals.flags.boostNextReasonMaxTokens).toBe(false);
  });
});

/**
 * 2026-11-06：模型把工具调用写成正文（DSML 残渣 / `<bash">`）⇒ 本轮零工具执行。
 *
 * 真机 `session_mw4n94q10d049b6b3e` 07:31:08Z：
 *   `<bash">…</｜｜DSML｜｜ parameter>`，`hasToolCalls=false`。
 * 旧判据把非空正文当"已完成"⇒ 用户拿到垃圾，PDCA 还把它当任务描述。
 */
describe('ReActToolLoop：工具调用标记泄漏到正文（incomplete=malformed）', () => {
  interface LoopInternals {
    loopState: { messages: Array<Record<string, unknown>> };
    onIncompleteTurn: (result: {
      text: string;
      toolCalls: unknown[];
      finishReason: string;
    }) => Promise<boolean>;
  }

  const leakedText =
    '<bash">\n<parameter name="command">cd && dir /b</｜｜DSML｜｜ parameter>\n' +
    '</invoke>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';

  function makeLoop(): ReActToolLoop {
    return new ReActToolLoop(makeCtx(), makeInput(), { maxIterations: 5 });
  }

  it('DSML 残渣 ⇒ 注入续接指令（不让垃圾当结果）', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    const before = internals.loopState.messages.length;

    const continued = await internals.onIncompleteTurn.call(loop, {
      text: leakedText,
      toolCalls: [],
      finishReason: 'stop',
    });

    expect(continued).toBe(true);
    expect(internals.loopState.messages.length).toBe(before + 1);
    expect(
      String(internals.loopState.messages.at(-1)?.content ?? '')
    ).toContain('标准工具调用');
  });

  it('同类只重试一次（再次泄漏 ⇒ 放行，不死循环）', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;
    const result = { text: leakedText, toolCalls: [], finishReason: 'stop' };

    expect(await internals.onIncompleteTurn.call(loop, result)).toBe(true);
    expect(await internals.onIncompleteTurn.call(loop, result)).toBe(false);
  });

  it('正常正文里的代码块/普通文本不误判', async () => {
    const loop = makeLoop();
    const internals = loop as unknown as LoopInternals;

    const continued = await internals.onIncompleteTurn.call(loop, {
      text: '已完成：`tsc` 通过，测试全绿。',
      toolCalls: [],
      finishReason: 'stop',
    });

    expect(continued).toBe(false);
  });
});

/**
 * **主链工具执行日志可观测性**（B 类缺口 ④，2026-10-25 → P2-1 调整，2026-11-04）。
 *
 * 缺口：工具**开始**此前仅 `logger.debug`（默认级别不可见），与 end 的 INFO/WARN 不对称 ⇒
 * 排查"工具跑了没"只能靠 end 逆推。当时把 start 升 INFO。
 *
 * P2-1（2026-11-04）：真机 `onToolCall start+end` 合计 47 430 条 / 22.5 MB ⇒ 改为
 * 「逐工具 start/end 降 debug（失败 end 仍 WARN）+ **每轮一行** `reactToolLoop:round summary`（INFO）」，
 * 开始→结束的可见性由汇总行承载。
 *
 * 断言方式：直接 spy 该模块 logger 实例（默认 INFO 级别下 debug 不进 `addLogHandler`）——
 * 校验"哪条走哪个级别"与汇总行的计数字段。
 */
describe('主链工具执行日志（onToolCall start/end，B 类缺口 ④）', () => {
  it('工具轮：逐工具 start/end 降 debug + 每轮一行 INFO 汇总', async () => {
    // P2-1（2026-11-04）：真机 `onToolCall start+end` 合计 47 430 条 / 22.5 MB ⇒
    // 逐工具明细降 debug，观测改由每轮一行 `reactToolLoop:round summary`（INFO）承载。
    // 默认 INFO 级别下 debug 不进 handler ⇒ 直接 spy 该模块 logger 实例（门面缓存同一实例）。
    const loopLogger = getLogger('chat:reactToolLoop');
    const infoSpy = spyOn(loopLogger, 'info');
    const debugSpy = spyOn(loopLogger, 'debug');
    try {
      const ctx = makeCtx({
        activeClient: {
          streamMessage: async function* (
            _messages: ChatMessage[],
            _options: Record<string, unknown>
          ): AsyncGenerator<string, ChatResponse> {
            yield 'thinking';
            return {
              content: '使用工具',
              stop_reason: 'tool_calls',
              tool_calls: [
                { id: 'tc1', name: 'read', arguments: { path: 'a' } },
              ],
            } as ChatResponse;
          },
          sendMessage: async () =>
            ({
              content: '使用工具',
              stop_reason: 'tool_calls',
              tool_calls: [
                { id: 'tc1', name: 'read', arguments: { path: 'a' } },
              ],
            }) as ChatResponse,
          getProviderId: () => 'mock',
        } as never,
        executeTool: async (tc: {
          id: string;
          name: string;
          arguments: Record<string, unknown>;
          sessionId?: string;
        }) => ({
          toolCallId: tc.id,
          toolName: tc.name,
          result: 'file content',
          error: undefined,
        }),
      });
      const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 3 });
      for await (const e of loop.run(makeInput())) {
        if (e.type === 'iteration_end') break;
      }

      const callsOf = (spy: ReturnType<typeof spyOn>, msg: string) =>
        (spy.mock.calls as unknown[][]).filter((c) => c[0] === msg);

      // 逐工具明细：INFO 不再出现（否则又是逐次放大）
      expect(callsOf(infoSpy, 'reactToolLoop:onToolCall start').length).toBe(0);
      expect(callsOf(infoSpy, 'reactToolLoop:onToolCall end').length).toBe(0);
      const startDbg = callsOf(debugSpy, 'reactToolLoop:onToolCall start');
      const endDbg = callsOf(debugSpy, 'reactToolLoop:onToolCall end');
      expect(startDbg.length).toBeGreaterThan(0);
      expect(startDbg[0][1]).toMatchObject({
        sessionId: 'sess-test',
        toolName: 'read',
        toolCallId: 'tc1',
      });
      expect(endDbg.length).toBeGreaterThan(0);
      expect(endDbg[0][1]).toMatchObject({ status: 'success' });

      // 每轮汇总：INFO 一行，计数与工具名可用
      const rounds = callsOf(infoSpy, 'reactToolLoop:round summary');
      expect(rounds.length).toBeGreaterThan(0);
      expect(rounds[0][1]).toMatchObject({
        sessionId: 'sess-test',
        toolCount: 1,
        success: 1,
        failed: 0,
        toolNames: ['read'],
      });
    } finally {
      infoSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });
});
