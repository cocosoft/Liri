/**
 * BaseAIProvider.readStreamChunkWithTimeout 防回归测试
 *
 * 覆盖 P2-13 流式读取超时机制的根因缺陷：
 * 修复前每轮 Promise.race 新建 60s 计时器但从不清除 —— 流活跃（每轮 read
 * 先于 timer 返回）时 timer 到期对已 settle 的 race 里的 promise reject，
 * 无人消费 → unhandledRejection（长响应 >60s 必现）。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import {
  BaseAIProvider,
  resolveStreamReadRetryBudget,
} from '../../src/ai/providers/BaseAIProvider.js';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { addLogHandler } from '@openliri/infra/monitoring';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('BaseAIProvider.readStreamChunkWithTimeout', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  afterEach(() => {
    process.removeListener('unhandledRejection', onUnhandled);
    unhandled.length = 0;
  });

  /** Object.create 绕过构造函数，直接访问 protected 方法 */
  function makeProvider(): BaseAIProvider {
    return Object.create(BaseAIProvider.prototype) as BaseAIProvider;
  }

  it('流活跃时每轮清除计时器，不产生孤儿超时 rejection（根因回归）', async () => {
    process.on('unhandledRejection', onUnhandled);
    const provider = makeProvider();

    let calls = 0;
    let canceled = 0;
    const reader = {
      async read() {
        calls++;
        return { done: false, value: new Uint8Array([1]) };
      },
      async cancel() {
        canceled++;
      },
      releaseLock() {},
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;

    // 模拟 5 轮快速读取，每轮间隔 2ms < timeout(10ms)：总时长超过单轮 timeout
    for (let i = 0; i < 5; i++) {
      const r = await (provider as any).readStreamChunkWithTimeout(reader, 10);
      expect(r.done).toBe(false);
      await sleep(2);
    }

    // 等待超过 timeout，确认无孤儿 rejection 且流未被误 cancel
    await sleep(30);
    expect(calls).toBe(5);
    expect(canceled).toBe(0);
    expect(unhandled).toHaveLength(0);
  });

  it('单次读取真挂起超过 timeout 时正常抛错且不泄漏 rejection', async () => {
    process.on('unhandledRejection', onUnhandled);
    const provider = makeProvider();

    let canceled = 0;
    let calls = 0;
    const reader = {
      async read() {
        calls++;
        // 首块正常返回（首 chunk 有 120s TTFB 保护，见 readStreamChunkWithTimeout），
        // 第二块起永不 resolve（真挂起）→ 走 20ms 无数据超时 → 快速抛错
        if (calls === 1) {
          return { done: false, value: new Uint8Array([1]) };
        }
        return new Promise<never>(() => {});
      },
      async cancel() {
        canceled++;
      },
      releaseLock() {},
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;

    // 第一次读取：首块正常返回
    const first = await (provider as any).readStreamChunkWithTimeout(
      reader,
      20
    );
    expect(first.done).toBe(false);

    // 第二次读取：真挂起 → 20ms 无数据超时（重试 2 次后）抛错
    await expect(
      (provider as any).readStreamChunkWithTimeout(reader, 20)
    ).rejects.toThrow(/无数据/);
    // 超时路径应取消底层流（释放挂起连接）
    expect(canceled).toBe(1);
    expect(unhandled).toHaveLength(0);
  });

  it('读取因 liri:system-abort 失败 ⇒ 清掉 timeout 计时器，不再误报流式读取超时', async () => {
    process.on('unhandledRejection', onUnhandled);
    const provider = makeProvider();
    (provider as unknown as { id: string }).id = 'abort-timer-test';
    const logs: Array<{ message?: unknown }> = [];
    const removeHandler = addLogHandler((entry) => {
      logs.push(entry as { message?: unknown });
    });
    let calls = 0;
    let canceled = 0;
    const reader = {
      async read() {
        calls++;
        if (calls === 1) {
          return { done: false, value: new Uint8Array([1]) };
        }
        await sleep(5);
        throw new Error('liri:system-abort');
      },
      async cancel() {
        canceled++;
      },
      releaseLock() {},
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;

    try {
      await (provider as any).readStreamChunkWithTimeout(reader, 20, 2);
      await expect(
        (provider as any).readStreamChunkWithTimeout(reader, 20, 2)
      ).rejects.toThrow('liri:system-abort');
      // 若 catch 未清理 timer，20ms 后会误报超时（STREAM_STALLED）
      await sleep(50);
      expect(canceled).toBe(1);
      expect(
        logs.some(
          (entry) =>
            String(entry.message ?? '').includes('[abort-timer-test]') &&
            String(entry.message ?? '').includes('流式读取超时')
        )
      ).toBe(false);
      expect(
        logs.some(
          (entry) =>
            String(entry.message ?? '').includes('[abort-timer-test]') &&
            String(entry.message ?? '').includes('流式读取异常')
        )
      ).toBe(true);
      expect(unhandled).toHaveLength(0);
    } finally {
      removeHandler();
    }
  });

  it('首次无数据超时后流恢复（重试窗口内读到数据）不报错', async () => {
    process.on('unhandledRejection', onUnhandled);
    const provider = makeProvider();

    let calls = 0;
    let canceled = 0;
    const reader = {
      async read() {
        calls++;
        if (calls === 1) {
          // 第一次调用挂起超过 timeout（20ms），模拟网络抖动/慢响应
          await sleep(40);
        }
        return { done: false, value: new Uint8Array([1]) };
      },
      async cancel() {
        canceled++;
      },
      releaseLock() {},
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;

    // timeout=20ms, timeoutRetries=1：首次超时（20ms）后自动重试窗口内（40ms）读到数据
    const r = await (provider as any).readStreamChunkWithTimeout(reader, 20, 1);
    expect(r.done).toBe(false);
    expect(calls).toBe(1); // 同一 read 挂起后恢复返回
    expect(canceled).toBe(0); // 恢复后不应取消流
    expect(unhandled).toHaveLength(0);
  });
});

/**
 * N-12（2026-11-06 真机）：内部重试预算必须对齐调用方的看门狗，否则 provider 会活过
 * `streamMessageFlow` 的超时（块间空闲 120s / TTFB 300s）⇒ 孤儿重试 + 回合卡住约 4 分钟。
 */
describe('N-12：流式读取内部重试预算对齐调用方看门狗', () => {
  it('块间（非首块）⇒ 0 次内部重试（90s < 调用方空闲竞速 120s）', () => {
    expect(resolveStreamReadRetryBudget(false, 2)).toBe(0);
    expect(resolveStreamReadRetryBudget(false, 0)).toBe(0);
  });

  it('首块（TTFB）⇒ 最多 1 次（120s×2=240s < 调用方 300s）', () => {
    expect(resolveStreamReadRetryBudget(true, 2)).toBe(1);
    expect(resolveStreamReadRetryBudget(true, 1)).toBe(1);
    expect(resolveStreamReadRetryBudget(true, 0)).toBe(0);
  });
});

/**
 * 2026-12-09（Kimi 复查 #1）：流式 span 必须在消费者提前 `.return()` 时收尾。
 * 修复前只在成功/throw 两条路径 endSpan ⇒ 取消回答时 span 永久留在 activeSpans。
 */
describe('#2738 llm.chat_stream span 在 AbortSignal 触发时结束', () => {
  it('消费一 chunk 后 abort 且不调用 return ⇒ span 立即结束并关闭内层生成器', async () => {
    const otel = getOTelTracing();
    const before = otel.getActiveSpanCount();
    const wrap = (
      BaseAIProvider as unknown as {
        wrapChatStreamMeasure: (
          label: string,
          createStream: () => AsyncGenerator<string, void>,
          maxRetries?: number,
          signal?: AbortSignal
        ) => AsyncGenerator<string, void>;
      }
    ).wrapChatStreamMeasure;
    const controller = new AbortController();
    let innerClosed = false;
    const stream = wrap(
      'test-provider',
      async function* () {
        try {
          yield 'a';
          await new Promise<void>(() => {});
        } finally {
          innerClosed = true;
        }
      },
      1,
      controller.signal
    );
    const first = await stream.next();
    expect(first.value).toBe('a');
    expect(otel.getActiveSpanCount()).toBe(before + 1);

    controller.abort();
    await sleep(10);
    expect(otel.getActiveSpanCount()).toBe(before);
    expect(innerClosed).toBe(true);
  });
});

describe('BaseAIProvider.wrapChatStreamMeasure span 收尾', () => {
  it('消费者提前 return ⇒ span 不泄漏', async () => {
    const otel = getOTelTracing();
    const before = otel.getActiveSpans().size;
    const wrap = (
      BaseAIProvider as unknown as {
        wrapChatStreamMeasure: (
          label: string,
          createStream: () => AsyncGenerator<string, void>,
          maxRetries?: number
        ) => AsyncGenerator<string, void>;
      }
    ).wrapChatStreamMeasure;

    const stream = wrap('test-provider', async function* () {
      yield 'a';
      yield 'b';
    });

    const first = await stream.next();
    expect(first.value).toBe('a');
    expect(otel.getActiveSpans().size).toBe(before + 1);

    await stream.return(undefined);
    expect(otel.getActiveSpans().size).toBe(before);
  });
});
