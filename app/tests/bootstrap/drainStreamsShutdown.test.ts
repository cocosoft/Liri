import { describe, expect, it } from 'bun:test';
import { drainActiveStreamsForShutdown } from '../../src/bootstrap/drainStreams';

describe('#2784 drainActiveStreamsForShutdown', () => {
  it('排空超时后调用 abortAllActiveStreams 并在收尾后返回 settledAfterAbort', async () => {
    let busy = true;
    let aborted = 0;
    const result = await drainActiveStreamsForShutdown(
      {
        hasActiveStreams: () => busy,
        abortAllActiveStreams: () => {
          aborted++;
          busy = false;
          return 1;
        },
      },
      {
        timeoutMs: 10,
        intervalMs: 1,
        abortSettleTimeoutMs: 10,
        sleep: async () => {},
        now: (() => {
          let t = 0;
          return () => (t += 100);
        })(),
      }
    );
    expect(aborted).toBe(1);
    expect(result.outcome).toBe('timeout');
    expect(result.aborted).toBe(1);
    expect(result.settledAfterAbort).toBe(true);
  });

  it('排空期间已结束 ⇒ 不调用 abort，settled', async () => {
    let busy = true;
    let aborted = 0;
    let ticks = 0;
    const result = await drainActiveStreamsForShutdown(
      {
        hasActiveStreams: () => busy,
        abortAllActiveStreams: () => {
          aborted++;
          return 1;
        },
      },
      {
        timeoutMs: 1000,
        intervalMs: 1,
        sleep: async () => {
          ticks++;
          busy = false;
        },
      }
    );
    expect(aborted).toBe(0);
    expect(result.outcome).toBe('settled');
    expect(result.aborted).toBe(0);
    expect(ticks).toBe(1);
  });

  it('#2819 排空超时先保存检查点，再以 daemon_restart 原因中止', async () => {
    const order: string[] = [];
    const result = await drainActiveStreamsForShutdown(
      {
        hasActiveStreams: () => true,
        saveCheckpoints: async () => {
          order.push('checkpoint');
        },
        abortAllActiveStreams: (reason?: string) => {
          order.push(`abort:${reason}`);
          return 1;
        },
      },
      {
        timeoutMs: 10,
        intervalMs: 1,
        abortSettleTimeoutMs: 10,
        sleep: async () => {},
        now: (() => {
          let t = 0;
          return () => (t += 100);
        })(),
      }
    );
    expect(order).toEqual(['checkpoint', 'abort:daemon_restart']);
    expect(result.abortReason).toBe('daemon_restart');
    expect(result.checkpointed).toBe(true);
  });

  it('无 abortAllActiveStreams / 未中止任何流 ⇒ 保留 timeout 结果且不抛错', async () => {
    const result = await drainActiveStreamsForShutdown(
      { hasActiveStreams: () => true },
      {
        timeoutMs: 10,
        intervalMs: 1,
        sleep: async () => {},
        now: (() => {
          let t = 0;
          return () => (t += 100);
        })(),
      }
    );
    expect(result.outcome).toBe('timeout');
    expect(result.aborted).toBe(0);
    expect(result.settledAfterAbort).toBeUndefined();
  });
});
