/**
 * N-12 后续（2026-11-06）：chunk 间等待的**心跳切片**回归锁。
 *
 * 原实现是一次 `sleep(120s)` 的静默竞速 —— 真机停滞时这段时间既无日志也无提示。
 * 现口径：按 `heartbeatMs` 切片，每片回调一次心跳（已等待/剩余）；到点抛
 * `STREAM_IDLE_TIMEOUT`（错误文案由调用方给定）。
 */
import { describe, expect, it } from 'bun:test';
import {
  awaitFirstChunkWithHeartbeat,
  awaitNextChunkWithHeartbeat,
} from '../../../src/chat/orchestrator/chunkIdleWait';

describe('awaitNextChunkWithHeartbeat（N-12 后续）', () => {
  it('chunk 及时到达 ⇒ 直接返回，不触发心跳', async () => {
    const beats: Array<{ waitedMs: number; remainingMs: number }> = [];
    const value = await awaitNextChunkWithHeartbeat({
      next: Promise.resolve('chunk'),
      timeoutMs: 100,
      heartbeatMs: 10,
      timeoutMessage: '不应触发',
      onHeartbeat: (info) => beats.push(info),
    });
    expect(value).toBe('chunk');
    expect(beats).toHaveLength(0);
  });

  it('停滞期间按心跳间隔留痕，超预算抛 STREAM_IDLE_TIMEOUT', async () => {
    const beats: Array<{ waitedMs: number; remainingMs: number }> = [];
    const never = new Promise<string>(() => {});
    const startedAt = Date.now();
    const error = await awaitNextChunkWithHeartbeat({
      next: never,
      timeoutMs: 60,
      heartbeatMs: 20,
      timeoutMessage: '停滞测试',
      onHeartbeat: (info) => beats.push(info),
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('STREAM_IDLE_TIMEOUT');
    expect((error as Error).message).toBe('停滞测试');
    // 至少两片心跳（20s/40s 两个切片），且确实等满了预算才抛错
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(60);
    // 剩余预算随心跳递减（排查时可直接读"还剩多久"）
    expect(beats[beats.length - 1].remainingMs).toBeLessThanOrEqual(
      beats[0].remainingMs
    );
    expect(beats[0].waitedMs).toBeGreaterThanOrEqual(15);
  });
});

/**
 * S3（2026-12-11）：首块（TTFB）等待从 `streamMessageFlow` 内联循环外移后的回归锁。
 *
 * 语义要求（与原内联实现逐字一致）：① 首块及时到达 ⇒ 零心跳、直接返回首块与 TTFB；
 * ② 停滞 ⇒ 每片心跳**下发给前端**（返回 chunk），到点由调用方的 `onTimeout` 抛错。
 */
describe('awaitFirstChunkWithHeartbeat（S3 首块等待）', () => {
  it('首块及时到达 ⇒ 不产心跳，TTFB 按注入的请求起点计', async () => {
    const first = { done: true as const, value: 'first-chunk' };
    const gen = awaitFirstChunkWithHeartbeat({
      next: Promise.resolve(first),
      timeoutMs: 1000,
      // 请求起点在 50ms 前 ⇒ TTFB 至少 50ms（证明计时基准是 requestStartAt 而非调用时刻）
      startedAt: Date.now() - 50,
      onHeartbeat: () => 'beat',
      onTimeout: () => new Error('不应触发'),
    });
    const step = await gen.next();
    if (step.done !== true) throw new Error('首块应立即返回（不应产心跳）');
    expect(step.value.result).toBe(first);
    expect(step.value.heartbeatCount).toBe(0);
    expect(step.value.elapsedMs).toBeGreaterThanOrEqual(50);
  });

  it('首块停滞 ⇒ 逐片下发心跳 chunk，到点由 onTimeout 抛错', async () => {
    const beats: number[] = [];
    const gen = awaitFirstChunkWithHeartbeat({
      next: new Promise<string>(() => {}),
      timeoutMs: 60,
      heartbeatMs: 20,
      onHeartbeat: ({ heartbeatCount }) => {
        beats.push(heartbeatCount);
        return 'beat';
      },
      onTimeout: ({ elapsedMs }) =>
        new Error(`首块超时（${Math.round(elapsedMs / 1000)}s）`),
    });
    const chunks: string[] = [];
    const error = await (async () => {
      try {
        for await (const chunk of gen) chunks.push(chunk);
        return null;
      } catch (e) {
        return e;
      }
    })();

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('首块超时');
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // 心跳计数从 1 递增（原内联实现在每条心跳前 +1）
    expect(beats).toEqual(
      Array.from({ length: beats.length }, (_unused, index) => index + 1)
    );
  });
});
