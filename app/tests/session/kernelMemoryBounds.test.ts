/**
 * KernelSessionRuntime 事件/投影缓存字节预算：重会话并发读取不无界常驻。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

async function seed(root: string) {
  const kernelRoot = join(root, 'kernel');
  const port = new JsonlSessionPersistence(kernelRoot);
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
  return { kernelRoot, port, store };
}

async function appendSession(
  runtime: KernelSessionRuntime,
  sessionId: string
): Promise<void> {
  const result = await runtime.append(
    sessionId,
    {
      type: 'user/message',
      time: 1,
      data: { content: 'x'.repeat(120), messageId: `u-${sessionId}` },
      schemaVersion: 1,
    },
    { isNewSession: true }
  );
  expect(result.ok).toBe(true);
}

describe('KernelSessionRuntime 缓存字节预算', () => {
  test('事件缓存按字节上限逐出最久未用会话', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kernel-bounds-events-'));
    roots.push(root);
    const { kernelRoot, port, store } = await seed(root);
    let openCalls = 0;
    const countingPort = Object.create(port) as JsonlSessionPersistence;
    const originalOpen = port.openReadOnly.bind(port);
    countingPort.openReadOnly = async (sessionId: string) => {
      openCalls += 1;
      return originalOpen(sessionId);
    };
    const runtime = new KernelSessionRuntime({
      port: countingPort,
      store,
      legacyFilePathForSession: (id) => join(root, 'legacy', id),
      projectionSnapshotRoot: kernelRoot,
      maxEventCacheBytes: 900,
    });
    await appendSession(runtime, 's-a');
    await appendSession(runtime, 's-b');

    await runtime.readAllEvents('s-a');
    await runtime.readAllEvents('s-b');
    const eventsCache = Reflect.get(runtime, 'eventsCache') as Map<
      string,
      unknown
    >;
    expect(eventsCache.size).toBe(1);
    expect(eventsCache.has('s-b')).toBe(true);
    expect(eventsCache.has('s-a')).toBe(false);
    const before = openCalls;
    await runtime.readAllEvents('s-a');
    expect(openCalls).toBeGreaterThan(before);
    await runtime.close();
  });

  test('投影缓存按字节上限逐出最久未用会话', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kernel-bounds-proj-'));
    roots.push(root);
    const { kernelRoot, port, store } = await seed(root);
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) => join(root, 'legacy', id),
      projectionSnapshotRoot: kernelRoot,
      maxProjectionCacheBytes: 900,
    });
    await appendSession(runtime, 's-a');
    await appendSession(runtime, 's-b');

    await runtime.observe('s-a');
    await runtime.observe('s-b');
    const caches = Reflect.get(runtime, 'caches') as Map<string, unknown>;
    expect(caches.size).toBe(1);
    expect(caches.has('s-b')).toBe(true);
    await runtime.close();
  });
});
