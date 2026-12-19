/**
 * OFF-11（2026-12-19）：MCPRequestQueue 真实队列回归。
 *
 * 守护：并发上限、读请求优先、满队拒绝、超时（等待/执行）、flush 显式拒绝等待者。
 */
import { describe, expect, it } from 'bun:test';
import { MCPRequestQueue } from '@openliri/office/doc/concurrency/MCPRequestQueue';
import type {
  MCPRequest,
  MCPRequestType,
  MCPResponse,
} from '@openliri/office/doc/types';

function req(id: string, type: MCPRequestType = 'read'): MCPRequest {
  return { id, type, command: 'noop', createdAt: Date.now() };
}

function ok(requestId: string): MCPResponse {
  return { requestId, success: true, duration: 0 };
}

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

describe('MCPRequestQueue（OFF-11 真实队列）', () => {
  it('并发上限：maxConcurrent=1 时逐个执行，完成后自动调度下一个', async () => {
    const queue = new MCPRequestQueue({ maxConcurrent: 1, maxPending: 10 });
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const started: string[] = [];
    queue.setExecutor(async (r) => {
      started.push(r.id);
      const gate = deferred<void>();
      gates.set(r.id, gate);
      await gate.promise;
      return ok(r.id);
    });

    const p1 = queue.enqueue(req('w1', 'write'));
    const p2 = queue.enqueue(req('w2', 'write'));
    await Promise.resolve();
    expect(started).toEqual(['w1']);
    expect(queue.getQueueSizes()).toEqual({ read: 0, write: 1 });

    gates.get('w1')!.resolve();
    await p1;
    await Promise.resolve();
    expect(started).toEqual(['w1', 'w2']);
    gates.get('w2')!.resolve();
    await p2;
    expect(queue.getPendingCount()).toBe(0);
  });

  it('读请求优先：空闲槽位先取读队列', async () => {
    const queue = new MCPRequestQueue({ maxConcurrent: 1, maxPending: 10 });
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const started: string[] = [];
    queue.setExecutor(async (r) => {
      started.push(r.id);
      const gate = deferred<void>();
      gates.set(r.id, gate);
      await gate.promise;
      return ok(r.id);
    });

    const p0 = queue.enqueue(req('blocking', 'write'));
    const p1 = queue.enqueue(req('w-wait', 'write'));
    const p2 = queue.enqueue(req('r-wait', 'read'));
    await Promise.resolve();
    expect(started).toEqual(['blocking']);

    gates.get('blocking')!.resolve();
    await p0;
    await Promise.resolve();
    expect(started).toEqual(['blocking', 'r-wait']);
    gates.get('r-wait')!.resolve();
    await p2;
    gates.get('w-wait')!.resolve();
    await p1;
  });

  it('满队拒绝：pending 达 maxPending 时立即报 DOC_QUEUE_FULL', async () => {
    const queue = new MCPRequestQueue({ maxConcurrent: 1, maxPending: 2 });
    const gate = deferred<void>();
    queue.setExecutor(async (r) => {
      if (r.id === 'slow') await gate.promise;
      return ok(r.id);
    });

    const p1 = queue.enqueue(req('slow'));
    const p2 = queue.enqueue(req('queued'));
    await expect(queue.enqueue(req('overflow'))).rejects.toMatchObject({
      code: 'DOC_QUEUE_FULL',
    });
    expect(queue.getPendingCount()).toBe(2);

    gate.resolve();
    await Promise.all([p1, p2]);
    expect(queue.getPendingCount()).toBe(0);
  });

  it('等待中超时：移出队列、拒绝调用方、释放计数', async () => {
    const queue = new MCPRequestQueue({
      maxConcurrent: 1,
      maxPending: 10,
      timeouts: { read: 30 },
    });
    const gate = deferred<void>();
    const started: string[] = [];
    queue.setExecutor(async (r) => {
      started.push(r.id);
      if (r.id === 'slow') await gate.promise;
      return ok(r.id);
    });

    const p1 = queue.enqueue(req('slow', 'write'));
    const p2 = queue.enqueue(req('will-timeout', 'read'));
    await expect(p2).rejects.toThrow('MCP 请求超时');
    expect(queue.getQueueSizes()).toEqual({ read: 0, write: 0 });

    gate.resolve();
    await p1;
    expect(started).toEqual(['slow']);
    expect(queue.getPendingCount()).toBe(0);
  });

  it('flush：等待中的请求被显式拒绝，不永久挂起；在飞请求不受影响', async () => {
    const queue = new MCPRequestQueue({ maxConcurrent: 1, maxPending: 10 });
    const gate = deferred<void>();
    queue.setExecutor(async (r) => {
      if (r.id === 'fly') await gate.promise;
      return ok(r.id);
    });

    const p1 = queue.enqueue(req('fly', 'write'));
    const p2 = queue.enqueue(req('queued'));
    await Promise.resolve();
    queue.flush();

    await expect(p2).rejects.toThrow('队列已清空');
    expect(queue.getQueueSizes()).toEqual({ read: 0, write: 0 });
    expect(queue.getPendingCount()).toBe(1);

    gate.resolve();
    await p1;
    expect(queue.getPendingCount()).toBe(0);
  });
});
