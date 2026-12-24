/**
 * 增量投影缓存：append 后已有缓存直接推进，observe/project 不因追加触发全量重读。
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
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-incremental-projection-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('增量投影缓存', () => {
  test('首次 observe 建立缓存，append 后 observe 复用缓存且包含新事件', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const rawPort = new JsonlSessionPersistence(kernelRoot);
    let openReadOnlyCalls = 0;
    const countingPort = Object.create(rawPort) as JsonlSessionPersistence;
    const originalOpenReadOnly = rawPort.openReadOnly.bind(rawPort);
    countingPort.openReadOnly = async (sessionId: string) => {
      openReadOnlyCalls += 1;
      return originalOpenReadOnly(sessionId);
    };
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const runtime = new KernelSessionRuntime({
      port: countingPort,
      store,
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
      projectionSnapshotRoot: kernelRoot,
    });
    await runtime.append(
      's-inc',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true },
    );
    await runtime.append('s-inc', {
      type: 'user/message',
      time: 2,
      data: { content: 'one', messageId: 'u1' },
      schemaVersion: 1,
    });
    openReadOnlyCalls = 0;
    const first = await runtime.observe('s-inc');
    expect(first.eventCount).toBe(2);
    expect(openReadOnlyCalls).toBe(1);

    await runtime.append('s-inc', {
      type: 'assistant/text',
      time: 3,
      data: { content: 'two', messageId: 'a1' },
      schemaVersion: 1,
    });
    const callsBeforeObserve = openReadOnlyCalls;
    const second = await runtime.observe('s-inc');
    expect(second.eventCount).toBe(3);
    expect(second.surface.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(openReadOnlyCalls).toBe(callsBeforeObserve);

    // search / checkpoint / readMessages 复用同一内存投影缓存，不再重复打开只读句柄
    const search = await runtime.search('s-inc', 'two');
    expect(search.some((h) => h.id === 'a1')).toBe(true);
    const cp = await runtime.checkpoint('s-inc', {
      checkpointId: 'cp-inc',
      createdAt: 1,
    });
    expect(cp.messages.some((m) => m.id === 'a1')).toBe(true);
    const messages = await runtime.readMessages('s-inc');
    expect(messages.length).toBe(2);
    expect(openReadOnlyCalls).toBe(callsBeforeObserve);
    await runtime.close();
  });
});
