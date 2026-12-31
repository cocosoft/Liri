/**
 * 会话 observation 元数据轻量读取：避免为 identity 反复解析完整 projection 快照。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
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
  const dir = mkdtempSync(join(tmpdir(), 'kernel-observation-meta-'));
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

async function seed(root: string) {
  const kernelRoot = join(root, 'kernel');
  const port = new JsonlSessionPersistence(kernelRoot);
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
  const runtime = new KernelSessionRuntime({
    port,
    store,
    legacyFilePathForSession: (id) => join(root, 'legacy', `${id}.jsonl`),
    projectionSnapshotRoot: kernelRoot,
  });
  await runtime.append(
    's-meta',
    { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
    { isNewSession: true }
  );
  await runtime.append('s-meta', {
    type: 'user/message',
    time: 2,
    data: { content: 'hello', messageId: 'u1' },
    schemaVersion: 1,
  });
  const full = await runtime.observe('s-meta');
  await runtime.close();
  return { kernelRoot, full };
}

function freshRuntime(
  root: string,
  kernelRoot: string,
  port: JsonlSessionPersistence
): { runtime: KernelSessionRuntime; openCalls: () => number } {
  let openCalls = 0;
  const countingPort = Object.create(port) as JsonlSessionPersistence;
  const originalOpenReadOnly = port.openReadOnly.bind(port);
  countingPort.openReadOnly = async (sessionId: string) => {
    openCalls += 1;
    return originalOpenReadOnly(sessionId);
  };
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  const runtime = new KernelSessionRuntime({
    port: countingPort,
    store,
    legacyFilePathForSession: (id) => join(root, 'legacy', `${id}.jsonl`),
    projectionSnapshotRoot: kernelRoot,
  });
  return { runtime, openCalls: () => openCalls };
}

describe('KernelSessionRuntime.observeMeta 轻量元数据', () => {
  test('新运行时读取 snapshot 元数据不打开事件日志；旧快照无元数据文件时仍不打开', async () => {
    const root = newRoot();
    const { kernelRoot, full } = await seed(root);
    const port = new JsonlSessionPersistence(kernelRoot);

    const first = freshRuntime(root, kernelRoot, port);
    const meta = await first.runtime.observeMeta('s-meta');
    expect(meta).toEqual({
      sessionId: 's-meta',
      generation: full.generation,
      lastSeq: full.lastSeq,
      eventCount: full.eventCount,
      eventRevision: full.eventRevision,
    });
    expect(first.openCalls()).toBe(0);
    await first.runtime.close();

    const sessionDir = join(
      kernelRoot,
      `s_${encodeURIComponent('s-meta')}`
    );
    const metaFiles = readdirSync(sessionDir).filter((name) =>
      name.includes('projection.meta')
    );
    expect(metaFiles.length).toBeGreaterThan(0);
    for (const name of metaFiles) {
      rmSync(join(sessionDir, name), { force: true });
    }

    const legacyMeta = freshRuntime(root, kernelRoot, port);
    const metaWithoutMetadataFile =
      await legacyMeta.runtime.observeMeta('s-meta');
    expect(metaWithoutMetadataFile).toEqual(meta);
    expect(legacyMeta.openCalls()).toBe(0);
    await legacyMeta.runtime.close();
  });

  test('无快照时回退读取事件，append 后返回新 revision', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const withSnapshot = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) => join(root, 'legacy', `${id}.jsonl`),
      projectionSnapshotRoot: kernelRoot,
    });
    const created = await withSnapshot.append(
      's-nosnap',
      {
        type: 'user/message',
        time: 1,
        data: { content: 'a', messageId: 'u1' },
        schemaVersion: 1,
      },
      { isNewSession: true }
    );
    expect(created.ok).toBe(true);

    const counted = freshRuntime(root, kernelRoot, port);
    const before = await counted.runtime.observeMeta('s-nosnap');
    expect(before?.eventCount).toBe(1);
    expect(before?.lastSeq).toBe(1);
    expect(counted.openCalls()).toBeGreaterThanOrEqual(1);
    await counted.runtime.close();

    await withSnapshot.observe('s-nosnap');
    const appended = await withSnapshot.append('s-nosnap', {
      type: 'assistant/text',
      time: 2,
      data: { content: 'b', messageId: 'a1' },
      schemaVersion: 1,
    });
    expect(appended.ok).toBe(true);
    const after = await withSnapshot.observeMeta('s-nosnap');
    expect(after?.eventCount).toBe(2);
    expect(after?.lastSeq).toBe(2);
    expect(after?.eventRevision).not.toBe(before?.eventRevision);
    await withSnapshot.close();
  });
});
