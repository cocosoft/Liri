/**
 * 会话内核运行期指标（W5 soak 观测）：append 成功/拒绝、租约冲突、
 * torn-tail 截断、恢复 closers 计数。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  KERNEL_HEALTH_LEVEL,
  KERNEL_METRIC,
  evaluateKernelHealth,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-metrics-'));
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

describe('会话内核运行期指标（W5）', () => {
  test('append 成功/不变量拒绝/租约冲突/torn-tail 截断计数', async () => {
    kernelMetrics.reset();
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    // 写入一条 turn/start 后尝试非法 turn/end（无开放轮次）→ 不变量拒绝
    const runtime = new KernelSessionRuntime({
      port,
      store: new SessionCanaryPolicyStore(join(root, 'policy.json')),
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
      enforceInvariants: true,
    });
    const handle = await port.openForWrite('s-metric');
    await handle.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await handle.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hi', messageId: 'u1' },
      schemaVersion: 1,
    });
    await handle.close();

    // 第二写者冲突
    const second = await port.openForWrite('s-metric');
    await expect(port.openForWrite('s-metric')).rejects.toThrow();
    await second.close();
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.leaseConflict]
    ).toBeGreaterThanOrEqual(1);

    // 通过不变量包装直接验证拒绝计数
    const invariant = new (
      await import('@modules/session/kernel/InvariantSessionPersistence')
    ).InvariantSessionPersistence(port);
    const badHandle = await invariant.openForWrite('s-metric');
    const bad = await badHandle.append({
      type: 'turn/start',
      time: 3,
      data: { turn: 2 },
      schemaVersion: 1,
    });
    expect(bad.ok).toBe(false);
    await badHandle.close();
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.appendRejected]
    ).toBeGreaterThanOrEqual(1);

    // 追加 torn-tail 后写打开触发截断计数
    const eventsPath = join(root, 'kernel', 's_s-metric', 'events.v2.jsonl');
    writeFileSync(
      eventsPath,
      `${JSON.stringify({
        type: 'system/info',
        seq: 1,
        time: 4,
        sessionId: 's-metric',
        data: { message: 'x' },
        schemaVersion: 1,
      })}\n{"type":"user/message","seq":2`,
      'utf-8'
    );
    const repair = await port.openForWrite('s-metric');
    await repair.close();
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.tornTailTruncated]
    ).toBeGreaterThanOrEqual(1);
    void runtime;
  });

  test('evaluateKernelHealth：全零 ok；拒绝/租约 warn；flush/恢复失败 fail', () => {
    expect(evaluateKernelHealth(kernelMetrics.snapshot()).level).toBe(
      KERNEL_HEALTH_LEVEL.ok
    );
    const warn = { ...kernelMetrics.snapshot(), appendRejected: 1 };
    expect(evaluateKernelHealth(warn).level).toBe(KERNEL_HEALTH_LEVEL.warn);
    const leaseWarn = { ...kernelMetrics.snapshot(), leaseConflict: 1 };
    expect(evaluateKernelHealth(leaseWarn).level).toBe(
      KERNEL_HEALTH_LEVEL.warn
    );
    const err = { ...kernelMetrics.snapshot(), durabilityFlushFailed: 1 };
    expect(evaluateKernelHealth(err).level).toBe(KERNEL_HEALTH_LEVEL.fail);
    const recoverErr = { ...kernelMetrics.snapshot(), recoveryFailures: 1 };
    expect(evaluateKernelHealth(recoverErr).level).toBe(
      KERNEL_HEALTH_LEVEL.fail
    );
  });

  test('恢复 closers 计数随补齐事件递增', async () => {
    kernelMetrics.reset();
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const writer = await port.openForWrite('s-recover-metric');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hi', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    const store = new SessionCanaryPolicyStore(join(root, 'policy.json'));
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) =>
        join(root, 'legacy', id, 'messages.jsonl'),
    });
    const plan = await runtime.recover('s-recover-metric');
    expect(plan.appended).toBeGreaterThan(0);
    expect(kernelMetrics.snapshot()[KERNEL_METRIC.recoveryClosers]).toBe(
      plan.appended
    );
    await runtime.close();
  });
});
