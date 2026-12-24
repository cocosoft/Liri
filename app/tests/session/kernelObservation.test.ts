/**
 * Task 13：SessionObservation 读取切面、revision 与快照身份隔离。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { snapshotPathForSession } from '@modules/session/kernel/SessionProjectionSnapshot';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-observation-'));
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
  return { kernelRoot, runtime };
}

describe('Task 13 SessionObservation', () => {
  test('observe 返回同一读取切面，快照命中与 append 后 revision 变化', async () => {
    const root = newRoot();
    const { runtime, kernelRoot } = await setup(root);
    await runtime.append(
      's-obs',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true }
    );
    await runtime.append('s-obs', {
      type: 'user/message',
      time: 2,
      data: { content: 'hello', messageId: 'u1' },
      schemaVersion: 1,
    });
    const first = await runtime.observe('s-obs');
    expect(first.sessionId).toBe('s-obs');
    expect(first.generation).toBe(1);
    expect(first.lastSeq).toBe(2);
    expect(first.eventCount).toBe(2);
    expect(first.summary.messageCount).toBe(1);
    expect(first.surface.messages.map((m) => m.id)).toEqual(['u1']);
    expect(first.projectionRevision).toBe('1:2:2');
    expect(existsSync(snapshotPathForSession(kernelRoot, 's-obs'))).toBe(true);

    const second = await runtime.observe('s-obs');
    expect(second).toEqual(first);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotHit]
    ).toBeGreaterThanOrEqual(1);

    await runtime.append('s-obs', {
      type: 'assistant/text',
      time: 3,
      data: { content: 'world', messageId: 'a1' },
      schemaVersion: 1,
    });
    const changed = await runtime.observe('s-obs');
    expect(changed.projectionRevision).not.toBe(first.projectionRevision);
    expect(changed.eventCount).toBe(3);
    expect(changed.surface.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    await runtime.close();
  });

  test('损坏快照与跨会话复制快照都按单会话重建', async () => {
    const root = newRoot();
    const { runtime, kernelRoot } = await setup(root);
    await runtime.append(
      's-a',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true }
    );
    await runtime.append('s-a', {
      type: 'user/message',
      time: 2,
      data: { content: 'a', messageId: 'ua' },
      schemaVersion: 1,
    });
    const obsA = await runtime.observe('s-a');
    const snapA = snapshotPathForSession(kernelRoot, 's-a');
    writeFileSync(snapA, '{broken', 'utf-8');
    const rebuilt = await runtime.observe('s-a');
    expect(rebuilt.summary).toEqual(obsA.summary);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotCorruptDiscarded]
    ).toBeGreaterThanOrEqual(1);

    await runtime.append(
      's-b',
      { type: 'turn/start', time: 1, data: { turn: 1 }, schemaVersion: 1 },
      { isNewSession: true }
    );
    await runtime.append('s-b', {
      type: 'user/message',
      time: 2,
      data: { content: 'b', messageId: 'ub' },
      schemaVersion: 1,
    });
    const snapB = snapshotPathForSession(kernelRoot, 's-b');
    writeFileSync(snapB, readFileSync(snapA, 'utf-8'), 'utf-8');
    kernelMetrics.reset();
    const obsB = await runtime.observe('s-b');
    expect(obsB.surface.messages.map((m) => m.id)).toEqual(['ub']);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.snapshotCorruptDiscarded]
    ).toBeGreaterThanOrEqual(1);
    await runtime.close();
  });
});
