/**
 * #2742：FetchInterceptor 流式读取的预期中止必须按 canceled 处理（不刷 warn、trace 标 canceled），
 * 真实读取异常仍保留 error 与 warn 便于定位。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { addLogHandler } from '@openliri/infra/monitoring';
import { FetchInterceptor } from '@openliri/infra/trace-recording';
import type {
  TraceEngine,
  TraceRecord,
} from '@openliri/infra/trace-recording';
import { createSystemAbortReason } from '@modules/query';

const originalFetch = globalThis.fetch;

function engineStub(): TraceEngine {
  return {
    getMode: () => 'all',
    getSlowThreshold: () => 0,
  } as unknown as TraceEngine;
}

function streamResponse(error: unknown): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
        )
      );
      setTimeout(() => controller.error(error), 0);
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function runIntercepted(error: unknown): Promise<{
  completed: TraceRecord;
  logs: Array<{ message?: unknown }>;
}> {
  const logs: Array<{ message?: unknown }> = [];
  const removeLog = addLogHandler((entry) => {
    logs.push(entry as { message?: unknown });
  });
  const records: TraceRecord[] = [];
  let markCompleted!: () => void;
  const completedPromise = new Promise<void>((resolve) => {
    markCompleted = resolve;
  });
  globalThis.fetch = (async () => streamResponse(error)) as typeof fetch;
  const interceptor = new FetchInterceptor();
  try {
    interceptor.install(engineStub(), (record) => {
      records.push(record);
      if (record.phase === 'completed') markCompleted();
    });
    await globalThis.fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'gpt-4o' }),
    });
    await Promise.race([
      completedPromise,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('record timeout')), 1000)
      ),
    ]);
    const completed = records.find((r) => r.phase === 'completed');
    if (!completed) throw new Error('completed record missing');
    return { completed, logs };
  } finally {
    interceptor.uninstall();
    globalThis.fetch = originalFetch;
    removeLog();
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('#2742 FetchInterceptor 流式中止分类', () => {
  it('liri:system-abort 读取中止 ⇒ trace 标 canceled、不刷 SSE reader error', async () => {
    const { completed, logs } = await runIntercepted(createSystemAbortReason());
    expect(completed.canceled).toBe(true);
    expect(
      logs.some(
        (entry) =>
          typeof entry.message === 'string' &&
          entry.message.includes('SSE reader error')
      )
    ).toBe(false);
  });

  it('真实读取异常 ⇒ 保留 error 与 warn 日志', async () => {
    const { completed, logs } = await runIntercepted(new Error('socket boom'));
    expect(completed.canceled).toBeUndefined();
    expect(completed.error).toContain('socket boom');
    expect(
      logs.some(
        (entry) =>
          typeof entry.message === 'string' &&
          entry.message.includes('SSE reader error')
      )
    ).toBe(true);
  });
});
