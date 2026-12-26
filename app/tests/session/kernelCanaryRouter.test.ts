/**
 * 阶段 P3：canary 路由编排服务端到端测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { CANARY_GATE_REASON } from '@modules/session/kernel/SessionCanaryGate';
import { SessionCanaryRouter } from '@modules/session/kernel/SessionCanaryRouter';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-canary-router-'));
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

const lines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

function setup(root: string) {
  const legacyDir = join(root, 'legacy');
  mkdirSync(legacyDir, { recursive: true });
  const port = new JsonlSessionPersistence(join(root, 'kernel'));
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  const router = new SessionCanaryRouter({
    store,
    port,
    legacyFilePathForSession: (id) => join(legacyDir, `${id}.jsonl`),
    autoRollbackOnMismatch: true,
  });
  return { legacyDir, port, store, router };
}

describe('canary 路由编排（P3）', () => {
  test('策略 off ⇒ 旧事实源且不要求影子', async () => {
    const root = newRoot();
    const { router } = setup(root);
    const d = await router.decide('s1', { isNewSession: true });
    expect(d.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d.reason).toBe(CANARY_GATE_REASON.policyLegacy);
  });

  test('存量会话影子一致 ⇒ 内核；篡改 ⇒ mismatch 自动回退并持久化', async () => {
    const root = newRoot();
    const { legacyDir, port, store, router } = setup(root);
    const legacyPath = join(legacyDir, 's1.jsonl');
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's1',
      port,
    });
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });

    const ok = await router.decide('s1');
    expect(ok.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(ok.reason).toBe(CANARY_GATE_REASON.shadowOk);

    // 篡改旧投影 ⇒ mismatch ⇒ 自动回退
    writeFileSync(
      legacyPath,
      `${lines.join('\n')}\n${JSON.stringify({
        id: 'u2',
        role: 'user',
        content: 'tampered',
        timestamp: 1700000000003,
      })}\n`,
      'utf-8'
    );
    const mismatch = await router.decide('s1');
    expect(mismatch.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(mismatch.reason).toBe(CANARY_GATE_REASON.shadowMismatch);
    const persisted = await store.load();
    expect(persisted.disableList).toEqual(['s1']);

    // 回退后即使旧投影恢复一致，仍保持旧事实源
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    const after = await router.decide('s1');
    expect(after.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(after.reason).toBe(CANARY_GATE_REASON.disabled);
  });

  test('新会话在 all/new-sessions 下免影子直接内核', async () => {
    const root = newRoot();
    const { store, router } = setup(root);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const d = await router.decide('s-new', { isNewSession: true });
    expect(d.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(d.reason).toBe(CANARY_GATE_REASON.newSession);
    expect(d.shadowStatus).toBeUndefined();
  });

  test('存量会话缺旧投影 ⇒ fail-closed 旧事实源', async () => {
    const root = newRoot();
    const { store, router } = setup(root);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const d = await router.decide('s-missing');
    expect(d.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d.reason).toBe(CANARY_GATE_REASON.shadowMissing);
  });

  test('missing-kernel 负缓存：重复 decide 不反复扫描旧投影，可失效重扫', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, 's-missing-kernel.jsonl');
    writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    let legacyPathCalls = 0;
    const router = new SessionCanaryRouter({
      store,
      port,
      legacyFilePathForSession: () => {
        legacyPathCalls += 1;
        return legacyPath;
      },
    });
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });

    const first = await router.decide('s-missing-kernel');
    expect(first.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(first.reason).toBe(CANARY_GATE_REASON.shadowMissing);
    const second = await router.decide('s-missing-kernel');
    expect(second.reason).toBe(CANARY_GATE_REASON.shadowMissing);
    expect(legacyPathCalls).toBe(1);

    router.invalidateShadowCache('s-missing-kernel');
    await router.decide('s-missing-kernel');
    expect(legacyPathCalls).toBe(2);
  });

  test('已切换会话免影子重扫，直接内核且不读取旧投影', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    let legacyReadCalls = 0;
    const router = new SessionCanaryRouter({
      store,
      port,
      legacyFilePathForSession: () => {
        legacyReadCalls += 1;
        throw new Error('switched session must not scan legacy projection');
      },
    });
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'all',
      switched: ['s-switched'],
    });
    const d = await router.decide('s-switched');
    expect(d.source).toBe(SESSION_FACT_SOURCE.kernel);
    expect(d.reason).toBe(CANARY_GATE_REASON.alreadySwitched);
    expect(legacyReadCalls).toBe(0);
  });
});
