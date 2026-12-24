import { afterEach, describe, expect, test } from 'bun:test';
import type http from 'http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_CANARY_MODE,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { promoteShadowVerifiedSessions } from '@modules/session/kernel/SessionCanaryPromotion';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import { handleHealthReport } from '../../src/infrastructure/http/handlers/analytics-handlers';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-canary-promote-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setUserDataDirOverride(null);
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

async function setup(root: string) {
  const legacyDir = join(root, 'legacy');
  const kernelDir = join(root, 'kernel');
  const policyPath = join(root, 'session-kernel-canary.json');
  const port = new JsonlSessionPersistence(kernelDir);
  const store = new SessionCanaryPolicyStore(policyPath);
  const writeLegacy = (sessionId: string, content: string): string => {
    const dir = join(legacyDir, sessionId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'messages.jsonl');
    writeFileSync(file, content, 'utf-8');
    return file;
  };

  const okPath = writeLegacy('s-ok', `${lines.join('\n')}\n`);
  const mismatchPath = writeLegacy('s-mismatch', `${lines.join('\n')}\n`);
  const disabledPath = writeLegacy('s-disabled', `${lines.join('\n')}\n`);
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
  await migrateLegacyMessagesToKernel({
    legacyFilePath: disabledPath,
    sessionId: 's-disabled',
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
    'utf-8',
  );
  await store.save({
    ...DEFAULT_SESSION_CANARY_POLICY,
    mode: SESSION_CANARY_MODE.all,
    disableList: ['s-disabled'],
  });
  return { legacyDir, kernelDir, policyPath, store };
}

describe('canary 自动提升', () => {
  test('dry-run 不写 policy，execute 只提升 shadow-ok 且保留 disabled/不可提升会话', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const dry = await promoteShadowVerifiedSessions({
      policyFilePath: policyPath,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(dry.execute).toBe(false);
    expect(dry.candidates).toBe(1);
    expect(dry.promoted).toBe(0);
    expect(dry.skippedDisabled).toBe(1);
    expect(dry.mismatched).toBe(1);
    expect(
      dry.items.find((i) => i.sessionId === 's-ok')?.action,
    ).toBe('promote');
    expect(
      dry.items.find((i) => i.sessionId === 's-disabled')?.action,
    ).toBe('skip-disabled');
    expect(
      dry.items.find((i) => i.sessionId === 's-mismatch')?.action,
    ).toBe('skip-mismatch');
    const store = new SessionCanaryPolicyStore(policyPath);
    const before = await store.load();
    expect(before.switched).toEqual([]);

    const run = await promoteShadowVerifiedSessions({
      policyFilePath: policyPath,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    expect(run.execute).toBe(true);
    expect(run.promoted).toBe(1);
    const after = await new SessionCanaryPolicyStore(policyPath).load();
    expect(after.switched).toEqual(['s-ok']);
    expect(after.disableList).toEqual(['s-disabled']);
    expect(existsSync(`${policyPath}.last-good.json`)).toBe(true);

    // 二次执行幂等：已 switched 不再被计为本次提升
    const second = await promoteShadowVerifiedSessions({
      policyFilePath: policyPath,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    expect(second.candidates).toBe(0);
    expect(second.promoted).toBe(0);
    expect(
      second.items.find((i) => i.sessionId === 's-ok')?.action,
    ).toBe('not-ready');
    const afterSecond = await new SessionCanaryPolicyStore(policyPath).load();
    expect(afterSecond.switched).toEqual(['s-ok']);
  });

  test('维护命令 promote 返回结构化结果', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.promote,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    expect(result.command).toBe('promote');
    if (result.command === 'promote') {
      expect(result.promotion.candidates).toBe(1);
      expect(result.promotion.promoted).toBe(0);
      expect(result.promotion.execute).toBe(false);
    }
  });

  test('健康报告输出策略 switched/disabled/allowlist 计数', async () => {
    const root = newRoot();
    const dataDir = join(root, 'data');
    const policyPath = join(dataDir, 'session-kernel-canary.json');
    mkdirSync(join(dataDir, 'session-kernel'), { recursive: true });
    await new SessionCanaryPolicyStore(policyPath).save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: SESSION_CANARY_MODE.all,
      switched: ['s-ok', 's-ok-2'],
      disableList: ['s-disabled'],
      allowlist: ['s-allow'],
    });
    setUserDataDirOverride(root);
    let body = '';
    const res = {
      writeHead: () => res,
      end: (data: string | Buffer) => {
        body = typeof data === 'string' ? data : data.toString('utf8');
      },
    } as unknown as http.ServerResponse;
    await handleHealthReport(
      {} as never,
      { headers: {} } as unknown as http.IncomingMessage,
      res,
    );
    const parsed = JSON.parse(body) as {
      sessionKernel?: Record<string, unknown>;
    };
    expect(parsed.sessionKernel?.switchedSessionCount).toBe(2);
    expect(parsed.sessionKernel?.disabledSessionCount).toBe(1);
    expect(parsed.sessionKernel?.allowlistSessionCount).toBe(1);
  });
});
