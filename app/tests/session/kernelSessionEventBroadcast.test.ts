/**
 * Task 21：会话事件写入成功后广播 session:event；失败不广播。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setBroadcastHandler } from '@openliri/infra/utils/eventBroadcast';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-session-broadcast-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setBroadcastHandler(() => {});
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('Task 21 会话事件广播', () => {
  test('内核 append 成功广播 session:event，策略 off 不广播', async () => {
    const root = newRoot();
    const calls: Array<{ event: string; data: Record<string, unknown> }> = [];
    setBroadcastHandler((event, data) => {
      calls.push({ event, data: data ?? {} });
    });
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const policyPath = join(root, 'canary.json');
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'off' });
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
    });
    const denied = await runtime.append('s-denied', {
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    expect(denied.ok).toBe(false);
    expect(calls).toHaveLength(0);

    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const allowed = await runtime.append(
      's-broadcast',
      {
        type: 'turn/start',
        time: 2,
        data: { turn: 1 },
        schemaVersion: 1,
      },
      { isNewSession: true },
    );
    expect(allowed.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.event).toBe('session:event');
    expect(calls[0]?.data.sessionId).toBe('s-broadcast');
    expect(
      (calls[0]?.data.event as { seq?: number } | undefined)?.seq,
    ).toBe(1);
    await runtime.close();
  });

  test('内核 recover 追加 closer 后广播 session:event', async () => {
    const root = newRoot();
    const calls: Array<{ event: string; data: Record<string, unknown> }> = [];
    setBroadcastHandler((event, data) => {
      calls.push({ event, data: data ?? {} });
    });
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-recover-broadcast');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.close();
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
    });
    const result = await runtime.recover('s-recover-broadcast', { now: 5 });
    expect(result.appended).toBe(1);
    expect(calls.some((c) => c.event === 'session:event')).toBe(true);
    const recovered = calls.find(
      (c) => (c.data.event as { type?: string } | undefined)?.type === 'turn/end',
    );
    expect(recovered).toBeDefined();
    await runtime.close();
  });

  test('旧 EventLogStorage append 成功广播 session:event', async () => {
    const root = newRoot();
    const calls: Array<{ event: string; data: Record<string, unknown> }> = [];
    setBroadcastHandler((event, data) => {
      calls.push({ event, data: data ?? {} });
    });
    mkdirSync(join(root, 'hashA', 's-legacy-broadcast'), { recursive: true });
    const log = new EventLogStorage('s-legacy-broadcast', 'hashA', root);
    const result = await log.append({
      type: 'turn/start',
      schemaVersion: 1,
      seq: 1,
      time: 10,
      sessionId: 's-legacy-broadcast',
      data: { turn: 1 },
    } as never);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.event).toBe('session:event');
    expect(calls[0]?.data.sessionId).toBe('s-legacy-broadcast');
    expect(
      (calls[0]?.data.event as { type?: string } | undefined)?.type,
    ).toBe('turn/start');
  });
});
