/**
 * 阶段 P3：迁移/切换只读预检报告测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  PREFLIGHT_ACTION,
  buildSessionMigrationPreflight,
  loadPolicyAndBuildPreflight,
} from '@modules/session/kernel/SessionMigrationPreflight';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-preflight-'));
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

function writeLegacy(dir: string, id: string, content: string): string {
  const sessionDir = join(dir, id);
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, 'messages.jsonl');
  writeFileSync(file, content, 'utf-8');
  return file;
}

async function setup() {
  const root = newRoot();
  const legacyDir = join(root, 'legacy');
  const port = new JsonlSessionPersistence(join(root, 'kernel'));
  const okPath = writeLegacy(legacyDir, 's-ok', `${lines.join('\n')}\n`);
  const mismatchPath = writeLegacy(
    legacyDir,
    's-mismatch',
    `${lines.join('\n')}\n`
  );
  writeLegacy(legacyDir, 's-ready', `${lines.join('\n')}\n`);
  writeLegacy(legacyDir, 's-empty', '\n');
  await migrateLegacyMessagesToKernel({
    legacyFilePath: okPath,
    sessionId: 's-ok',
    port,
  });
  await migrateLegacyMessagesToKernel({
    legacyFilePath: mismatchPath,
    sessionId: 's-mismatch',
    port,
  });
  writeFileSync(
    mismatchPath,
    `${lines.join('\n')}\n${JSON.stringify({
      id: 'u2',
      role: 'user',
      content: 'tampered',
      timestamp: 1700000000003,
    })}\n`,
    'utf-8'
  );
  return { root, legacyDir, port };
}

describe('迁移/切换只读预检报告（P3）', () => {
  test('分类 can-switch / migrate-first / mismatch / keep-legacy 汇总', async () => {
    const { legacyDir, port } = await setup();
    const before = await port.list();
    const report = await buildSessionMigrationPreflight({
      legacySessionsDir: legacyDir,
      port,
      policy: { ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' },
    });
    expect(report.total).toBe(4);
    expect(report.canSwitch).toBe(1);
    expect(report.needsMigration).toBe(1);
    expect(report.mismatched).toBe(1);
    expect(report.keepLegacy).toBe(1);
    const byId = Object.fromEntries(report.items.map((i) => [i.sessionId, i]));
    expect(byId['s-ok'].action).toBe(PREFLIGHT_ACTION.canSwitch);
    expect(byId['s-ok'].gate.source).toBe('kernel');
    expect(byId['s-ok'].shadowOk).toBe(true);
    expect(byId['s-ready'].action).toBe(PREFLIGHT_ACTION.migrateFirst);
    expect(byId['s-mismatch'].action).toBe(PREFLIGHT_ACTION.mismatch);
    expect(byId['s-empty'].action).toBe(PREFLIGHT_ACTION.keepLegacy);
    // 全程只读
    expect(await port.list()).toEqual(before);
  });

  test('策略 off ⇒ 已迁移一致会话也不允许切换', async () => {
    const { legacyDir, port } = await setup();
    const report = await buildSessionMigrationPreflight({
      legacySessionsDir: legacyDir,
      port,
      policy: { ...DEFAULT_SESSION_CANARY_POLICY, mode: 'off' },
    });
    expect(report.canSwitch).toBe(0);
    const ok = report.items.find((i) => i.sessionId === 's-ok');
    expect(ok?.action).toBe(PREFLIGHT_ACTION.keepLegacy);
    expect(ok?.gate.source).toBe('legacy');
  });

  test('从策略文件加载并生成预检报告', async () => {
    const { root, legacyDir, port } = await setup();
    const policyPath = join(root, 'canary.json');
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s-ok', 's-ready'],
    });
    const report = await loadPolicyAndBuildPreflight(
      legacyDir,
      port,
      policyPath
    );
    const byId = Object.fromEntries(report.items.map((i) => [i.sessionId, i]));
    expect(byId['s-ok'].action).toBe(PREFLIGHT_ACTION.canSwitch);
    expect(byId['s-ready'].action).toBe(PREFLIGHT_ACTION.migrateFirst);
    expect(byId['s-mismatch'].action).toBe(PREFLIGHT_ACTION.keepLegacy);
  });
});
