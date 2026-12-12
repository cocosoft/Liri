/**
 * 单一 step 原语（L3，2026-12-12）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §5.1 L3 ——
 * 「两套请求装配（外层 turn 尝试循环 / 工具循环推理轮）⇒ 单一 step 原语」。
 *
 * 本文件只钉**形状与判定口径**（两个 owner 的策略不在此断言）：
 *   - `tools` 为空时**不下发**（不发空数组，避免 provider 判定为"有工具但为空"）
 *   - `maxTokens` / `signal` 与各自 `options` 展开合并时**覆盖**同名键
 *   - `messages` 按引用透传（循环内替换数组后，下一次请求必须看到新值）
 *   - `hasStepToolCalls`：`undefined` / 空数组一律为「无工具调用」
 */

import { describe, expect, it } from 'bun:test';
import {
  buildStepLlmRequest,
  hasStepToolCalls,
} from '../../src/chat/stepRequest';

describe('buildStepLlmRequest', () => {
  it('工具定义为空/缺省时 tools 为 undefined（不下发空数组）', () => {
    const empty = buildStepLlmRequest({
      messages: [],
      maxTokens: 1024,
      toolDefinitions: [],
    });
    expect(empty.overrides.tools).toBeUndefined();

    const absent = buildStepLlmRequest({ messages: [], maxTokens: 1024 });
    expect(absent.overrides.tools).toBeUndefined();
  });

  it('工具定义非空时按引用透传（不复制数组）', () => {
    const toolDefinitions = [
      {
        type: 'function',
        function: { name: 'read_file', description: 'read', parameters: {} },
      },
    ] as unknown as Parameters<
      typeof buildStepLlmRequest
    >[0]['toolDefinitions'];
    const step = buildStepLlmRequest({
      messages: [],
      maxTokens: 2048,
      toolDefinitions,
    });
    expect(step.overrides.tools).toBe(toolDefinitions);
  });

  it('覆盖项与 options 合并时覆盖同名键（顺序：options → overrides）', () => {
    const controller = new AbortController();
    const step = buildStepLlmRequest({
      messages: [],
      maxTokens: 4096,
      signal: controller.signal,
    });
    const base = { maxTokens: 512, signal: null, temperature: 0.2 };
    const options = { ...base, ...step.overrides };
    expect(options.maxTokens).toBe(4096);
    expect(options.signal).toBe(controller.signal);
    expect(options.temperature).toBe(0.2);
  });

  it('messages 按引用透传（循环内替换后下一次请求读到新值）', () => {
    const messages: Record<string, unknown>[] = [{ role: 'user' }];
    const step = buildStepLlmRequest({ messages, maxTokens: 1024 });
    expect(step.messages).toBe(messages as unknown);
    messages.push({ role: 'assistant' });
    expect(step.messages).toHaveLength(2);
  });
});

describe('hasStepToolCalls', () => {
  it('空响应 / 空数组 / 缺省均为无工具调用', () => {
    expect(hasStepToolCalls(undefined)).toBe(false);
    expect(hasStepToolCalls(null)).toBe(false);
    expect(hasStepToolCalls({ tool_calls: undefined })).toBe(false);
    expect(hasStepToolCalls({ tool_calls: [] })).toBe(false);
  });

  it('非空数组为有工具调用', () => {
    expect(
      hasStepToolCalls({
        tool_calls: [{ id: 'c1', name: 'read_file', arguments: {} }],
      })
    ).toBe(true);
  });
});
