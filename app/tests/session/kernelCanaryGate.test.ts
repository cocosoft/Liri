/**
 * 阶段 P3：canary 切换门禁（影子检查 + 自动回退）测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyStore,
  resolveSessionFactSource,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  CANARY_GATE_REASON,
  enforceSessionCanaryGate,
  evaluateSessionCanaryGate,
} from '@modules/session/kernel/SessionCanaryGate';
import type { ShadowScanResult } from '@modules/session/kernel/SessionShadowScanner';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-canary-gate-'));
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

function scan(
  status: ShadowScanResult['status'],
  ok: boolean
): ShadowScanResult {
  return {
    sessionId: 's1',
    status,
    legacyPath: '/tmp/legacy.jsonl',
    legacyMessages: 2,
    kernelEvents: 2,
    badLines: 0,
    ok,
  };
}

const policy = {
  ...DEFAULT_SESSION_CANARY_POLICY,
  mode: 'all' as const,
};

describe('canary 切换门禁（P3）', () => {
  test('新会话允许直接走内核', () => {
    const d = evaluateSessionCanaryGate(policy, 's-new', {
      isNewSession: true,
    });
    expect(d.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(d.allowedKernel).toBe(true);
    expect(d.reason).toBe(CANARY_GATE_REASON.newSession);
  });

  test('存量会话影子通过 ⇒ 切内核；mismatch/missing ⇒ fail-closed 留旧', () => {
    const ok = evaluateSessionCanaryGate(policy, 's1', {
      shadow: scan('compared', true),
    });
    expect(ok).toEqual({
      sessionId: 's1',
      source: SESSION_FACT_SOURCE.kernel,
      allowedKernel: true,
      reason: CANARY_GATE_REASON.shadowOk,
      shadowStatus: 'compared',
      shadowOk: true,
    });

    const mismatch = evaluateSessionCanaryGate(policy, 's1', {
      shadow: scan('compared', false),
    });
    expect(mismatch.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(mismatch.allowedKernel).toBe(false);
    expect(mismatch.reason).toBe(CANARY_GATE_REASON.shadowMismatch);

    const missing = evaluateSessionCanaryGate(policy, 's1', {
      shadow: scan('missing-kernel', false),
    });
    expect(missing.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(missing.reason).toBe(CANARY_GATE_REASON.shadowMissing);
  });

  test('存量会话缺影子结果默认阻断；显式 requireShadowForExisting=false 可放行', () => {
    const blocked = evaluateSessionCanaryGate(policy, 's1');
    expect(blocked.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(blocked.reason).toBe(CANARY_GATE_REASON.shadowRequired);

    const allowed = evaluateSessionCanaryGate(policy, 's1', {
      requireShadowForExisting: false,
    });
    expect(allowed.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(allowed.reason).toBe(CANARY_GATE_REASON.shadowSkipped);
  });

  test('策略禁止/回退优先，不因影子通过而放行', () => {
    const disabled = {
      ...policy,
      disableList: ['s1'],
    };
    const d = evaluateSessionCanaryGate(disabled, 's1', {
      shadow: scan('compared', true),
    });
    expect(d.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d.reason).toBe(CANARY_GATE_REASON.disabled);

    const off = { ...DEFAULT_SESSION_CANARY_POLICY };
    const d2 = evaluateSessionCanaryGate(off, 's1', {
      shadow: scan('compared', true),
    });
    expect(d2.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d2.reason).toBe(CANARY_GATE_REASON.policyLegacy);
  });

  test('switched 会话免影子门禁；disableList 仍优先', () => {
    const switched = { ...policy, switched: ['s1'] };
    const d = evaluateSessionCanaryGate(switched, 's1', {
      shadow: scan('compared', false),
    });
    expect(d.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(d.allowedKernel).toBe(true);
    expect(d.reason).toBe(CANARY_GATE_REASON.alreadySwitched);

    const disabled = { ...switched, disableList: ['s1'] };
    const d2 = evaluateSessionCanaryGate(disabled, 's1', {
      shadow: scan('compared', true),
    });
    expect(d2.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d2.reason).toBe(CANARY_GATE_REASON.disabled);
  });

  test('自动回退：mismatch 写入 disableList，后续始终旧事实源', async () => {
    const root = newRoot();
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({
      mode: 'allowlist',
      allowlist: ['s1'],
      disableList: [],
      switched: [],
    });
    const current = await store.load();
    const decision = await enforceSessionCanaryGate(current, 's1', {
      shadow: scan('compared', false),
      store,
      autoRollbackOnMismatch: true,
    });
    expect(decision.source).toBe(SESSION_FACT_SOURCE.legacy);
    const after = await store.load();
    expect(after.disableList).toEqual(['s1']);
    expect(resolveSessionFactSource(after, 's1')).toBe(
      SESSION_FACT_SOURCE.legacy
    );

    // 再次门禁（即使影子通过）也保持旧事实源
    const again = evaluateSessionCanaryGate(after, 's1', {
      shadow: scan('compared', true),
    });
    expect(again.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(again.reason).toBe(CANARY_GATE_REASON.disabled);
  });
});
