/**
 * 投影/搜索缓存有界 LRU：大量会话访问后不会无界常驻内存。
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
  const dir = mkdtempSync(join(tmpdir(), 'kernel-cache-bound-'));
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

describe('投影缓存有界 LRU', () => {
  test('访问 40 个会话后缓存持有量不超过上限，最近会话保留', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
      projectionSnapshotRoot: kernelRoot,
    });
    for (let i = 0; i < 40; i += 1) {
      const sid = `s-${i}`;
      await runtime.append(
        sid,
        {
          type: 'turn/start',
          time: i + 1,
          data: { turn: 1 },
          schemaVersion: 1,
        },
        { isNewSession: true }
      );
      await runtime.observe(sid);
    }
    const caches = Reflect.get(runtime, 'caches') as Map<string, unknown>;
    const generations = Reflect.get(runtime, 'cacheGenerations') as Map<
      string,
      unknown
    >;
    expect(caches.size).toBeLessThanOrEqual(32);
    expect(generations.size).toBeLessThanOrEqual(32);
    expect(caches.has('s-39')).toBe(true);
    expect(caches.has('s-0')).toBe(false);
    await runtime.observe('s-39');
    await runtime.close();
  }, 30000);
});
