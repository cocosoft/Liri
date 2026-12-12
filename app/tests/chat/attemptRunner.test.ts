/**
 * 一次尝试的执行原语（L3 阶段 P2，2026-12-12）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §9.3 ——
 * 「`runAttemptOnce()`：形状 → 发流 → 帧归一 → 结果」。
 *
 * 本文件钉**口径等价**（P2 不改变行为）：
 *   - 帧归一与拆分前的 `typeof chunk === 'string'` / `chunk?.type === 'thinking'` 一致；
 *   - 结果判定的 `tool_calls` 非空判据与 `hasStepToolCalls` 同源，空响应不猜；
 *   - 请求形状：`maxTokens` / `signal` / `tools` 覆盖 `options` 同名键，其余键透传。
 */

import { describe, expect, it } from 'bun:test';
import type { ChatMessage, ChatResponse } from '../../src/ai';
import {
  buildAttemptResult,
  normalizeAttemptFrame,
  runAttemptOnce,
} from '../../src/chat/attempt/attemptRunner';

describe('normalizeAttemptFrame', () => {
  it('字符串帧为正文（原样透传）', () => {
    expect(normalizeAttemptFrame('hi')).toEqual({ kind: 'text', text: 'hi' });
  });

  it('type=thinking 为思考帧（保留原 chunk 引用）', () => {
    const chunk = { type: 'thinking' as const, content: 'why' };
    const frame = normalizeAttemptFrame(chunk);
    expect(frame.kind).toBe('thinking');
    if (frame.kind === 'thinking') expect(frame.chunk).toBe(chunk);
  });

  it('其余一律整帧忽略（null / undefined / 其它 type）', () => {
    expect(normalizeAttemptFrame(null).kind).toBe('ignore');
    expect(normalizeAttemptFrame(undefined).kind).toBe('ignore');
    expect(normalizeAttemptFrame({ type: 'other' }).kind).toBe('ignore');
  });
});

describe('buildAttemptResult', () => {
  it('空响应：无工具调用、无 stopReason / usage', () => {
    const result = buildAttemptResult(undefined);
    expect(result.hasToolCalls).toBe(false);
    expect(result.stopReason).toBeUndefined();
    expect(result.usage).toBeUndefined();
  });

  it('tool_calls 非空 ⇒ 有工具调用；stop_reason / usage 原样透传', () => {
    const result = buildAttemptResult({
      tool_calls: [{ id: 'c1' }],
      stop_reason: 'length',
      usage: { prompt_tokens: 1 },
    });
    expect(result.hasToolCalls).toBe(true);
    expect(result.stopReason).toBe('length');
    expect(result.usage).toEqual({ prompt_tokens: 1 });
  });

  it('tool_calls 为空数组 ⇒ 无工具调用（不按内容猜）', () => {
    expect(buildAttemptResult({ tool_calls: [] }).hasToolCalls).toBe(false);
  });
});

describe('runAttemptOnce', () => {
  function makeClient() {
    const calls: Array<{
      messages: ChatMessage[];
      options?: Record<string, unknown>;
    }> = [];
    const client = {
      streamMessage(
        messages: ChatMessage[],
        options?: Record<string, unknown>
      ): AsyncGenerator<string, ChatResponse> {
        calls.push({ messages, options });
        return (async function* () {
          yield 'x';
          return { content: 'x' } as unknown as ChatResponse;
        })();
      },
    };
    return { calls, client };
  }

  it('maxTokens / signal 覆盖 options 同名键，其余键透传', () => {
    const { calls, client } = makeClient();
    const controller = new AbortController();
    const messages = [{ role: 'user' }];

    runAttemptOnce({
      client,
      messages,
      maxTokens: 2048,
      signal: controller.signal,
      options: { maxTokens: 512, temperature: 0.3 },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].options?.maxTokens).toBe(2048);
    expect(calls[0].options?.signal).toBe(controller.signal);
    expect(calls[0].options?.temperature).toBe(0.3);
    // messages 按引用透传（循环内替换数组后，下一次请求读到新值）
    expect(calls[0].messages as unknown).toBe(messages);
  });

  it('无工具定义 ⇒ 不下发空 tools 数组；有定义 ⇒ 按引用下发', () => {
    const empty = makeClient();
    runAttemptOnce({
      client: empty.client,
      messages: [],
      maxTokens: 1024,
      toolDefinitions: [],
    });
    expect(empty.calls[0].options?.tools).toBeUndefined();

    const withTools = makeClient();
    const toolDefinitions = [
      {
        type: 'function',
        function: { name: 'read_file', description: 'read', parameters: {} },
      },
    ] as unknown as Parameters<typeof runAttemptOnce>[0]['toolDefinitions'];
    runAttemptOnce({
      client: withTools.client,
      messages: [],
      maxTokens: 1024,
      toolDefinitions,
    });
    expect(withTools.calls[0].options?.tools).toBe(toolDefinitions);
  });

  it('返回的是 provider 的流本身（调用方自己泵帧，循环不在此）', async () => {
    const { client } = makeClient();
    const gen = runAttemptOnce({ client, messages: [], maxTokens: 1024 });
    const first = await gen.next();
    expect(first.value).toBe('x');
    const done = await gen.next();
    expect(done.done).toBe(true);
  });
});
