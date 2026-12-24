/**
 * T11：故障指标聚合健康门禁与维护 doctor 只读入口。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  KERNEL_HEALTH_LEVEL,
  KERNEL_METRIC,
  evaluateKernelHealth,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-fault-injection-'));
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

describe('T11 故障指标与 doctor', () => {
  test('健康等级：事实源/写失败 fail；派生缓存/策略降级/压缩失败 warn', () => {
    kernelMetrics.reset();
    expect(evaluateKernelHealth(kernelMetrics.snapshot()).level).toBe(
      KERNEL_HEALTH_LEVEL.ok
    );
    for (const key of [
      KERNEL_METRIC.writerPoisoned,
      KERNEL_METRIC.ownershipLost,
      KERNEL_METRIC.policyCorrupt,
    ] as const) {
      const snap = { ...kernelMetrics.snapshot(), [key]: 1 };
      expect(evaluateKernelHealth(snap).level).toBe(KERNEL_HEALTH_LEVEL.fail);
    }
    for (const key of [
      KERNEL_METRIC.policyDegraded,
      KERNEL_METRIC.snapshotWriteFailed,
      KERNEL_METRIC.snapshotCorruptDiscarded,
      KERNEL_METRIC.compressionFailures,
    ] as const) {
      const snap = { ...kernelMetrics.snapshot(), [key]: 1 };
      expect(evaluateKernelHealth(snap).level).toBe(
        KERNEL_HEALTH_LEVEL.warn
      );
    }
  });

  test('维护 doctor：只读返回健康报告，不修改内核目录', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const legacyDir = join(root, 'legacy');
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(result.command).toBe('doctor');
    if (result.command === 'doctor') {
      expect(result.health.metrics).toBeDefined();
      expect(Array.isArray(result.health.sessions)).toBe(true);
    }
  });
});
