/**
 * 内核 JSONL 写失败 poison、耐久屏障与恢复契约（T1）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import type { SessionEventInput } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-jsonl-write-failure-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  kernelMetrics.reset();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function msg(content: string): SessionEventInput<'user/message'> {
  return {
    type: 'user/message',
    time: 1700000000000,
    data: { content, messageId: `m-${content}` },
    schemaVersion: 1,
  };
}

interface FaultState {
  eventWrites: number;
  failWriteOn: number;
  failEventSyncOnce: boolean;
  syncedPaths: string[];
  dirSyncs: number;
}

function faultFs(root: string, sessionId: string) {
  const sessionDir = join(root, `s_${encodeURIComponent(sessionId)}`);
  const state: FaultState = {
    eventWrites: 0,
    failWriteOn: 0,
    failEventSyncOnce: false,
    syncedPaths: [],
    dirSyncs: 0,
  };
  const wrapHandle = (handle: any, path: string) =>
    new Proxy(handle, {
      get(target, prop) {
        if (prop === 'write') {
          return async (...args: unknown[]) => {
            if (/events(\.v\d+)?\.jsonl$/.test(path)) {
              state.eventWrites += 1;
              if (
                state.failWriteOn > 0 &&
                state.eventWrites === state.failWriteOn
              ) {
                throw new Error('injected event write failure');
              }
            }
            return target.write(...args);
          };
        }
        if (prop === 'sync') {
          return async () => {
            state.syncedPaths.push(path);
            if (
              /events(\.v\d+)?\.jsonl$/.test(path) &&
              state.failEventSyncOnce
            ) {
              state.failEventSyncOnce = false;
              throw new Error('injected event sync failure');
            }
            return target.sync();
          };
        }
        const value = (target as Record<PropertyKey, unknown>)[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const wrapped: any = { ...fs };
  wrapped.open = async (
    path: string | URL,
    flags: string | number,
    mode?: number
  ) => {
    const p = String(path);
    if (p === sessionDir) {
      // 模拟目录句柄可 sync（Windows 上真实 open(dir,'r') 可能不可用）
      return {
        sync: async () => {
          state.dirSyncs += 1;
        },
        close: async () => {},
      };
    }
    const handle = await fs.open(path as string, flags as string, mode);
    return wrapHandle(handle, p);
  };
  return { fsImpl: wrapped as typeof fs, state };
}

describe('内核 JSONL 写失败与耐久屏障（T1）', () => {
  test('写失败 poison：后续 append 拒绝、flush 报错、重开从合法尾恢复且无 seq 空洞', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const { fsImpl, state } = faultFs(kernelRoot, 's-poison');
    state.failWriteOn = 2;
    const port = new JsonlSessionPersistence(kernelRoot, { fs: fsImpl });
    const handle = await port.openForWrite('s-poison');
    expect(await handle.append(msg('one'))).toEqual({ ok: true, seq: 1 });

    const failed = await handle.append(msg('two'));
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe('SESSION_WRITE_FAILED');
      expect(failed.message).toContain('injected event write failure');
    }
    const afterPoison = await handle.append(msg('three'));
    expect(afterPoison).toEqual({
      ok: false,
      code: 'SESSION_WRITE_FAILED',
      message: expect.stringContaining('injected event write failure'),
    });
    await expect(handle.flush()).rejects.toThrow(
      'injected event write failure'
    );
    let closeError: unknown;
    try {
      await handle.close();
    } catch (err) {
      closeError = err;
    }
    expect(closeError).toBeInstanceOf(Error);
    expect(state.eventWrites).toBe(2);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.writerPoisoned]
    ).toBeGreaterThanOrEqual(1);

    // 重开：只保留已确认的 seq1；后续新事件从 seq2 开始，不产生空洞
    const reopenedPort = new JsonlSessionPersistence(kernelRoot);
    const reopened = await reopenedPort.openForWrite('s-poison');
    const appended = await reopened.append(msg('after-reopen'));
    expect(appended).toEqual({ ok: true, seq: 2 });
    await reopened.close();
    const reader = await reopenedPort.openReadOnly('s-poison');
    const events = [];
    for await (const e of reader.readAll()) events.push(e);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(events.map((e) => (e.data as { content?: string }).content)).toEqual(
      ['one', 'after-reopen']
    );
  });

  test('flush/fsync 失败 poison：durabilityFlushFailed 与 writerPoisoned 可见', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const { fsImpl, state } = faultFs(kernelRoot, 's-flush-fail');
    state.failEventSyncOnce = true;
    const port = new JsonlSessionPersistence(kernelRoot, { fs: fsImpl });
    const handle = await port.openForWrite('s-flush-fail');
    expect(await handle.append(msg('data'))).toEqual({ ok: true, seq: 1 });
    await expect(handle.flush()).rejects.toThrow('injected event sync failure');
    const after = await handle.append(msg('more'));
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.code).toBe('SESSION_WRITE_FAILED');
    const snapshot = kernelMetrics.snapshot();
    expect(
      snapshot[KERNEL_METRIC.durabilityFlushFailed]
    ).toBeGreaterThanOrEqual(1);
    expect(snapshot[KERNEL_METRIC.writerPoisoned]).toBeGreaterThanOrEqual(1);
    try {
      await handle.close();
    } catch {
      // close 可暴露写失败；资源必须已释放
    }
  });

  test('format/截断/迁移发布执行文件与父目录同步', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const { fsImpl, state } = faultFs(kernelRoot, 's-durable');
    const port = new JsonlSessionPersistence(kernelRoot, { fs: fsImpl });
    const handle = await port.openForWrite('s-durable');
    await handle.append(msg('durable'));
    await handle.close();
    expect(state.syncedPaths.some((p) => p.includes('format.json.tmp.'))).toBe(
      true
    );
    expect(state.dirSyncs).toBeGreaterThanOrEqual(1);
    expect(
      state.syncedPaths.some((p) => /events(\.v\d+)?\.jsonl$/.test(p))
    ).toBe(true);
  });
});
