/**
 * T6：每会话版本化投影快照、身份绑定与损坏隔离。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import { snapshotPathForSession } from '@modules/session/kernel/SessionProjectionSnapshot';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-projection-snapshot-'));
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

async function setup(root: string) {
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
  return { kernelRoot, port, store, runtime };
}

describe('内核投影快照（T6）', () => {
  test('首读重建并落盘每会话快照；二次读命中快照且结果一致', async () => {
    const root = newRoot();
    const { port, runtime, kernelRoot } = await setup(root);
    const first = await runtime.append(
      's-snap',
      {
        type: 'turn/start',
        time: 1,
        data: { turn: 1 },
        schemaVersion: 1,
      },
      { isNewSession: true }
    );
    expect(first.ok).toBe(true);
    await runtime.append('s-snap', {
      type: 'user/message',
      time: 2,
      data: { content: 'snapshot needle', messageId: 'u1' },
      schemaVersion: 1,
    });
    await runtime.append('s-snap', {
      type: 'turn/end',
      time: 3,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    const p1 = await runtime.project('s-snap');
    expect(p1.summary.messageCount).toBe(1);
    expect(p1.surface.messages.map((m) => m.id)).toEqual(['u1']);
    const snapshotPath = snapshotPathForSession(kernelRoot, 's-snap');
    expect(existsSync(snapshotPath)).toBe(true);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotRebuild]
    ).toBeGreaterThanOrEqual(1);

    const p2 = await runtime.project('s-snap');
    expect(p2.summary).toEqual(p1.summary);
    expect(p2.surface.messages.map((m) => m.id)).toEqual(
      p1.surface.messages.map((m) => m.id)
    );
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotHit]
    ).toBeGreaterThanOrEqual(1);
    await runtime.close();
    void port;
  });

  test('快照损坏只影响该会话并重建；append 后投影包含新事件', async () => {
    const root = newRoot();
    const { runtime, kernelRoot } = await setup(root);
    await runtime.append(
      's-corrupt-snap',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true }
    );
    await runtime.append('s-corrupt-snap', {
      type: 'user/message',
      time: 2,
      data: { content: 'before', messageId: 'u1' },
      schemaVersion: 1,
    });
    const before = await runtime.project('s-corrupt-snap');
    const snapshotPath = snapshotPathForSession(kernelRoot, 's-corrupt-snap');
    writeFileSync(snapshotPath, '{broken-snapshot', 'utf-8');
    kernelMetrics.reset();
    const rebuilt = await runtime.project('s-corrupt-snap');
    expect(rebuilt.summary).toEqual(before.summary);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotCorruptDiscarded]
    ).toBeGreaterThanOrEqual(1);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotRebuild]
    ).toBeGreaterThanOrEqual(1);

    await runtime.append('s-corrupt-snap', {
      type: 'assistant/text',
      time: 3,
      data: { content: 'after', messageId: 'a1' },
      schemaVersion: 1,
    });
    const after = await runtime.project('s-corrupt-snap');
    expect(after.surface.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(existsSync(snapshotPath)).toBe(true);
    await runtime.close();
  });

  test('运行时删除会话同步清理其投影快照', async () => {
    const root = newRoot();
    const { runtime, kernelRoot } = await setup(root);
    await runtime.append(
      's-delete-snap',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true }
    );
    await runtime.project('s-delete-snap');
    const snapshotPath = snapshotPathForSession(kernelRoot, 's-delete-snap');
    expect(existsSync(snapshotPath)).toBe(true);
    await runtime.delete('s-delete-snap');
    expect(existsSync(snapshotPath)).toBe(false);
    await runtime.close();
  });
});
