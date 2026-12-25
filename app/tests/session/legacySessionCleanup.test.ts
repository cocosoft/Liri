import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_CANARY_MODE,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  executeLegacyCleanup,
  planLegacyCleanup,
} from '@modules/session/kernel/LegacySessionCleanup';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-cleanup-'));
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

const messageLines = [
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
].join('\n');

async function seedKernelSession(
  kernelDir: string,
  sessionId: string
): Promise<void> {
  const port = new JsonlSessionPersistence(kernelDir);
  const handle = await port.openForWrite(sessionId);
  await handle.append({ type: 'turn/start', time: 1, data: { turn: 1 } });
  await handle.append({
    type: 'user/message',
    time: 2,
    data: { content: 'hi', messageId: 'u1' },
  });
  await handle.append({
    type: 'assistant/text',
    time: 3,
    data: { content: 'ok', messageId: 'a1' },
  });
  await handle.append({
    type: 'turn/end',
    time: 4,
    data: { turn: 1, finishReason: 'stop' },
  });
  await handle.close();
}

async function setup(root: string) {
  const legacyDir = join(root, 'legacy');
  const kernelDir = join(root, 'kernel');
  const policyPath = join(root, 'policy.json');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(kernelDir, { recursive: true });
  const writeLegacy = (id: string, content: string): void => {
    const dir = join(legacyDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'messages.jsonl'), content, 'utf-8');
  };
  writeLegacy('s-switched', messageLines);
  writeLegacy('s-disabled', messageLines);
  writeLegacy('s-unmigrated', messageLines);
  writeLegacy('s-mismatch', messageLines);
  const emptyDir = join(legacyDir, 's-empty');
  mkdirSync(emptyDir, { recursive: true });
  writeFileSync(join(emptyDir, 'messages.jsonl'), '', 'utf-8');
  mkdirSync(join(legacyDir, 's-meta'), { recursive: true });

  await seedKernelSession(kernelDir, 's-switched');
  await seedKernelSession(kernelDir, 's-disabled');
  await seedKernelSession(kernelDir, 's-mismatch');
  // 篡改 legacy 造成影子 mismatch
  writeFileSync(
    join(legacyDir, 's-disabled', 'messages.jsonl'),
    `${messageLines}\n${JSON.stringify({ id: 'u2', role: 'user', content: 'x', timestamp: 3 })}`,
    'utf-8'
  );
  writeFileSync(
    join(legacyDir, 's-mismatch', 'messages.jsonl'),
    `${messageLines}\n${JSON.stringify({ id: 'u2', role: 'user', content: 'x', timestamp: 3 })}`,
    'utf-8'
  );
  await new SessionCanaryPolicyStore(policyPath).save({
    ...DEFAULT_SESSION_CANARY_POLICY,
    mode: SESSION_CANARY_MODE.all,
    switched: ['s-switched'],
    disableList: ['s-disabled'],
  });
  return { legacyDir, kernelDir, policyPath };
}

describe('LegacySessionCleanup', () => {
  test('plan 分类候选与跳过原因', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const plan = await planLegacyCleanup({
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    expect(plan.total).toBe(6);
    expect(plan.candidates.map((c) => c.sessionId).sort()).toEqual([
      's-empty',
      's-meta',
      's-switched',
    ]);
    const byId = Object.fromEntries(
      plan.candidates.map((c) => [c.sessionId, c])
    );
    expect(byId['s-switched']?.reason).toBe('migrated-switched');
    expect(byId['s-switched']?.kernelSessionExists).toBe(true);
    expect(byId['s-empty']?.reason).toBe('empty');
    expect(byId['s-meta']?.reason).toBe('meta-missing');
    const skipped = Object.fromEntries(
      plan.skipped.map((s) => [s.sessionId, s.reason])
    );
    expect(skipped['s-disabled']).toBe('disabled-session');
    expect(skipped['s-unmigrated']).toBe('unmigrated-session');
    expect(skipped['s-mismatch']).toBe('shadow-mismatch');
  });

  test('disableList 会话与带 session.json overlay 的 switched 会话绝不进入候选', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    writeFileSync(
      join(legacyDir, 's-switched', 'session.json'),
      JSON.stringify({
        metadata: { messageOverrides: [{ id: 'u1', content: 'edited' }] },
      }),
      'utf-8'
    );
    const plan = await planLegacyCleanup({
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    const candidates = plan.candidates.map((c) => c.sessionId);
    expect(candidates).not.toContain('s-disabled');
    expect(candidates).not.toContain('s-switched');
    const skipped = Object.fromEntries(
      plan.skipped.map((s) => [s.sessionId, s.reason])
    );
    expect(skipped['s-disabled']).toBe('disabled-session');
    expect(skipped['s-switched']).toBe('legacy-overlay-present');
  });

  test('dry-run 不改任何文件、不产生 manifest', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const backupDir = join(root, 'backup');
    const result = await executeLegacyCleanup({
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      backupDir,
    });
    expect(result.execute).toBe(false);
    expect(result.moved).toBe(0);
    expect(result.manifestPath).toBeUndefined();
    expect(result.items.filter((i) => i.status === 'would-move')).toHaveLength(
      3
    );
    expect(existsSync(join(legacyDir, 's-switched'))).toBe(true);
    expect(existsSync(join(legacyDir, 's-empty'))).toBe(true);
  });

  test('execute 移动到 backup、写 manifest，且不触碰 kernel 目录', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const kernelBefore = readdirSync(kernelDir).sort();
    const policyBefore = await new SessionCanaryPolicyStore(policyPath).load();
    const backupDir = join(root, 'backup');
    const result = await executeLegacyCleanup({
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      backupDir,
      execute: true,
    });
    expect(result.execute).toBe(true);
    expect(result.moved).toBe(3);
    expect(result.manifestPath).toBeTruthy();
    expect(existsSync(result.manifestPath!)).toBe(true);
    for (const id of ['s-switched', 's-empty', 's-meta']) {
      expect(existsSync(join(legacyDir, id))).toBe(false);
      expect(existsSync(join(backupDir, id))).toBe(true);
    }
    expect(existsSync(join(legacyDir, 's-disabled'))).toBe(true);
    expect(existsSync(join(legacyDir, 's-unmigrated'))).toBe(true);
    expect(existsSync(join(legacyDir, 's-mismatch'))).toBe(true);
    expect(readdirSync(kernelDir).sort()).toEqual(kernelBefore);
    const policyAfter = await new SessionCanaryPolicyStore(policyPath).load();
    expect(policyAfter).toEqual(policyBefore);
  });

  test('备份目标冲突时不覆盖已有备份且保留原目录', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = await setup(root);
    const backupDir = join(root, 'backup');
    const conflictDir = join(backupDir, 's-switched');
    mkdirSync(conflictDir, { recursive: true });
    writeFileSync(join(conflictDir, 'existing.txt'), 'keep', 'utf-8');
    const result = await executeLegacyCleanup({
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      backupDir,
      execute: true,
    });
    expect(result.moved).toBe(2);
    expect(result.items.find((i) => i.sessionId === 's-switched')?.status).toBe(
      'skipped'
    );
    expect(existsSync(join(legacyDir, 's-switched'))).toBe(true);
    expect(readFileSync(join(conflictDir, 'existing.txt'), 'utf-8')).toBe(
      'keep'
    );
  });
});
