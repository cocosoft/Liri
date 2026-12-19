/**
 * OFF-21（2026-12-19）：渲染并发队列回归（并发上限、排队超时、异常释放槽位）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DocumentRenderError,
  withRenderQueueSlot,
} from '@openliri/infra/media/doc/renderService';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('渲染并发队列（OFF-21）', () => {
  it('并发上限：前 2 个立即执行，第 3 个排队并在槽位释放后启动', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<string>>>();
    const started: string[] = [];
    const task = (id: string) => () => {
      started.push(id);
      const gate = deferred<string>();
      gates.set(id, gate);
      return gate.promise;
    };

    const p1 = withRenderQueueSlot(task('a'));
    const p2 = withRenderQueueSlot(task('b'));
    const p3 = withRenderQueueSlot(task('c'));
    await Promise.resolve();
    expect(started).toEqual(['a', 'b']);

    gates.get('a')!.resolve('a-done');
    await expect(p1).resolves.toBe('a-done');
    await Promise.resolve();
    expect(started).toEqual(['a', 'b', 'c']);

    gates.get('b')!.resolve('b-done');
    gates.get('c')!.resolve('c-done');
    await expect(p2).resolves.toBe('b-done');
    await expect(p3).resolves.toBe('c-done');
  });

  it('排队超时：等待超时返回 RENDER_TIMEOUT，不占用槽位', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = [];
    const blocking = () => {
      const gate = deferred<string>();
      gates.push(gate);
      return gate.promise;
    };
    const p1 = withRenderQueueSlot(blocking);
    const p2 = withRenderQueueSlot(blocking);
    await Promise.resolve();

    const timed = withRenderQueueSlot(blocking, 20);
    let caught: unknown;
    try {
      await timed;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentRenderError);
    expect((caught as DocumentRenderError).code).toBe('RENDER_TIMEOUT');

    gates[0]!.resolve('1');
    gates[1]!.resolve('2');
    await expect(p1).resolves.toBe('1');
    await expect(p2).resolves.toBe('2');
  });

  it('任务异常仍释放槽位：后续任务可执行', async () => {
    await expect(
      withRenderQueueSlot(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    const results = await Promise.all([
      withRenderQueueSlot(async () => 'ok-1'),
      withRenderQueueSlot(async () => 'ok-2'),
      withRenderQueueSlot(async () => 'ok-3'),
    ]);
    expect(results).toEqual(['ok-1', 'ok-2', 'ok-3']);
  });
});
