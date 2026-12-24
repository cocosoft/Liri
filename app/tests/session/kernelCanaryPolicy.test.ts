/**
 * 阶段 P3：按会话 canary 事实源路由策略与持久化存储测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_CANARY_MODE,
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyCorruptionError,
  SessionCanaryPolicyStore,
  normalizeSessionCanaryPolicy,
  resolveSessionFactSource,
  type SessionCanaryPolicy,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-canary-'));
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

function policy(partial: Partial<SessionCanaryPolicy>): SessionCanaryPolicy {
  return { ...DEFAULT_SESSION_CANARY_POLICY, ...partial };
}

describe('canary 事实源路由（P3）', () => {
  test('off 恒旧；all 恒新；allowlist 仅名单内；new-sessions 仅新会话', () => {
    expect(resolveSessionFactSource(policy({ mode: 'off' }), 's1')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
    expect(resolveSessionFactSource(policy({ mode: 'all' }), 's1')).toBe(
      SESSION_FACT_SOURCE.kernel
    );
    expect(
      resolveSessionFactSource(
        policy({ mode: 'allowlist', allowlist: ['s1'] }),
        's1'
      )
    ).toBe(SESSION_FACT_SOURCE.kernel);
    expect(
      resolveSessionFactSource(
        policy({ mode: 'allowlist', allowlist: ['s1'] }),
        's2'
      )
    ).toBe(SESSION_FACT_SOURCE.legacy);
    expect(
      resolveSessionFactSource(policy({ mode: 'new-sessions' }), 's-new', {
        isNewSession: true,
      })
    ).toBe(SESSION_FACT_SOURCE.kernel);
    expect(
      resolveSessionFactSource(policy({ mode: 'new-sessions' }), 's-old')
    ).toBe(SESSION_FACT_SOURCE.legacy);
    expect(
      resolveSessionFactSource(
        policy({ mode: 'new-sessions', allowlist: ['s-old'] }),
        's-old'
      )
    ).toBe(SESSION_FACT_SOURCE.kernel);
  });

  test('disableList 回退优先于 all/allowlist/new', () => {
    const p = policy({
      mode: 'all',
      allowlist: ['s1'],
      disableList: ['s1'],
    });
    expect(resolveSessionFactSource(p, 's1')).toBe(SESSION_FACT_SOURCE.legacy);
    expect(resolveSessionFactSource(p, 's2')).toBe(SESSION_FACT_SOURCE.kernel);
  });

  test('switched 会话在非 off 模式下免策略名单直接走内核；mode off 仍回旧', () => {
    const switchedPolicy = policy({
      mode: 'new-sessions',
      switched: ['s-switched'],
    });
    expect(resolveSessionFactSource(switchedPolicy, 's-switched')).toBe(
      SESSION_FACT_SOURCE.kernel
    );
    const offPolicy = policy({ mode: 'off', switched: ['s-switched'] });
    expect(resolveSessionFactSource(offPolicy, 's-switched')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
  });

  test('空 sessionId 恒旧', () => {
    expect(resolveSessionFactSource(policy({ mode: 'all' }), '')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
  });

  test('策略规范化：非法 mode/去重/sort', () => {
    expect(normalizeSessionCanaryPolicy(null)).toEqual(
      DEFAULT_SESSION_CANARY_POLICY
    );
    const normalized = normalizeSessionCanaryPolicy({
      mode: 'bogus',
      allowlist: ['b', 'a', 'a', 1],
      disableList: ['z'],
    });
    expect(normalized).toEqual({
      mode: 'off',
      allowlist: ['a', 'b'],
      disableList: ['z'],
      switched: [],
    });
    const mode = normalizeSessionCanaryPolicy({
      mode: SESSION_CANARY_MODE.newSessions,
    });
    expect(mode.mode).toBe('new-sessions');
  });

  test('策略存储：缺失/损坏回默认；保存/加载；disable/enable 回退', async () => {
    const root = newRoot();
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    expect(await store.load()).toEqual(DEFAULT_SESSION_CANARY_POLICY);

    const saved = await store.save({
      mode: 'allowlist',
      allowlist: ['s1'],
      disableList: [],
      switched: [],
    });
    expect(saved.allowlist).toEqual(['s1']);
    expect(await store.load()).toEqual(saved);

    const disabled = await store.disableSession('s1');
    expect(disabled.disableList).toEqual(['s1']);
    expect(await resolveSessionFactSource(disabled, 's1')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
    expect(resolveSessionFactSource(disabled, 's1')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
    const enabled = await store.enableSession('s1');
    expect(enabled.disableList).toEqual([]);
    expect(resolveSessionFactSource(enabled, 's1')).toBe(
      SESSION_FACT_SOURCE.kernel
    );

    const corruptPath = join(root, 'corrupt.json');
    writeFileSync(corruptPath, '{not-json', 'utf-8');
    const corruptStore = new SessionCanaryPolicyStore(corruptPath);
    await expect(corruptStore.load()).rejects.toBeInstanceOf(
      SessionCanaryPolicyCorruptionError
    );
    const semanticCorruptPath = join(root, 'semantic-corrupt.json');
    writeFileSync(semanticCorruptPath, '{}', 'utf-8');
    await expect(
      new SessionCanaryPolicyStore(semanticCorruptPath).load()
    ).rejects.toBeInstanceOf(SessionCanaryPolicyCorruptionError);
    writeFileSync(
      semanticCorruptPath,
      JSON.stringify({ mode: 'all', disableList: 'not-array' }),
      'utf-8'
    );
    await expect(
      new SessionCanaryPolicyStore(semanticCorruptPath).load()
    ).rejects.toBeInstanceOf(SessionCanaryPolicyCorruptionError);
    writeFileSync(
      semanticCorruptPath,
      JSON.stringify({ mode: 'all' }),
      'utf-8'
    );
    const validLegacy = await new SessionCanaryPolicyStore(
      semanticCorruptPath
    ).load();
    expect(validLegacy.mode).toBe('all');
  });

  test('策略损坏：备份恢复并标记 degraded；主备都坏 fail-closed 且不静默 off', async () => {
    const root = newRoot();
    kernelMetrics.reset();
    const filePath = join(root, 'canary-recovery.json');
    const store = new SessionCanaryPolicyStore(filePath);
    const saved = await store.save(policy({ mode: 'all', switched: ['s1'] }));
    expect(saved.switched).toEqual(['s1']);
    const backupPath = `${filePath}.last-good.json`;
    expect(await Bun.file(backupPath).json()).toEqual(saved);

    writeFileSync(filePath, '{broken-primary', 'utf-8');
    const degradedStore = new SessionCanaryPolicyStore(filePath);
    const degraded = await degradedStore.load();
    expect(degraded).toEqual(saved);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.policyDegraded]
    ).toBeGreaterThanOrEqual(1);
    expect(degradedStore.getLastLoadStatus().degraded).toBe(true);

    writeFileSync(backupPath, '{broken-backup', 'utf-8');
    kernelMetrics.reset();
    await expect(
      new SessionCanaryPolicyStore(filePath).load()
    ).rejects.toBeInstanceOf(SessionCanaryPolicyCorruptionError);
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.policyCorrupt]
    ).toBeGreaterThanOrEqual(1);
  });

  test('跨进程协调锁保护策略写入，死进程陈旧协调锁可回收', async () => {
    const root = newRoot();
    const filePath = join(root, 'canary-lock.json');
    const store = new SessionCanaryPolicyStore(filePath);
    const lockDir = `${filePath}.lock`;
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999999, processStartedAt: 1, nonce: 'dead' }),
      'utf-8'
    );
    const saved = await store.save(
      policy({ mode: 'allowlist', allowlist: ['s1'] })
    );
    expect(saved.allowlist).toEqual(['s1']);
    await expect(Bun.file(join(lockDir, 'owner.json')).exists()).resolves.toBe(
      false
    );
    expect(await store.load()).toEqual(saved);
  });

  test('并发 markSwitched/disable 不丢更新（同路径跨实例串行化 + 唯一临时文件）', async () => {
    const root = newRoot();
    const filePath = join(root, 'canary-concurrent.json');
    const storeA = new SessionCanaryPolicyStore(filePath);
    const storeB = new SessionCanaryPolicyStore(filePath);
    await storeA.save(policy({ mode: 'all' }));
    const ids = Array.from({ length: 12 }, (_, i) => `s-${i}`);
    await Promise.all(
      ids.map((id, index) =>
        (index % 2 === 0 ? storeA : storeB).markSwitched(id)
      )
    );
    const afterSwitch = await storeA.load();
    expect(afterSwitch.switched).toEqual([...ids].sort());

    await Promise.all([
      storeA.disableSession('s-0'),
      storeB.disableSession('s-1'),
      storeA.disableSession('s-2'),
    ]);
    const afterDisable = await storeA.load();
    expect(afterDisable.disableList).toEqual(['s-0', 's-1', 's-2']);
    expect(afterDisable.switched).not.toContain('s-0');
    expect(afterDisable.switched).not.toContain('s-1');
    expect(afterDisable.switched).not.toContain('s-2');
    expect(afterDisable.switched).toContain('s-3');
  });
});
