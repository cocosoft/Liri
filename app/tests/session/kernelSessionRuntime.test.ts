/**
 * 阶段 P2/P3：新内核会话运行时门面端到端测试。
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
import {
  KERNEL_RUNTIME_REASON,
  KernelSessionRuntime,
} from '@modules/session/kernel/KernelSessionRuntime';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-runtime-'));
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

const legacyLines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello alpha',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world beta',
    timestamp: 1700000000002,
  }),
];

async function setup(root: string) {
  const legacyDir = join(root, 'legacy');
  mkdirSync(legacyDir, { recursive: true });
  const legacyPath = join(legacyDir, 's1.jsonl');
  writeFileSync(legacyPath, `${legacyLines.join('\n')}\n`, 'utf-8');
  const port = new JsonlSessionPersistence(join(root, 'kernel'));
  await migrateLegacyMessagesToKernel({
    legacyFilePath: legacyPath,
    sessionId: 's1',
    port,
  });
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  const runtime = new KernelSessionRuntime({
    port,
    store,
    legacyFilePathForSession: (id) => join(legacyDir, `${id}.jsonl`),
    autoRollbackOnMismatch: true,
  });
  return { port, store, runtime, legacyPath };
}

describe('新内核会话运行时门面（P2/P3）', () => {
  test('策略允许且影子通过 ⇒ append/搜索/检查点/关闭链路', async () => {
    const root = newRoot();
    const { port, store, runtime } = await setup(root);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });

    const d = await runtime.decide('s1');
    expect(d.source).toBe(SESSION_FACT_SOURCE.kernel);

    const before = await runtime.project('s1');
    expect(before.summary.title).toBeUndefined();
    expect(before.summary.roundCount).toBe(1);

    const append = await runtime.append('s1', {
      type: 'assistant/text',
      time: 1700000000003,
      data: { content: 'gamma kernel', messageId: 'a2' },
      schemaVersion: 1,
    });
    expect(append.ok).toBe(true);
    if (append.ok) expect(append.seq).toBeGreaterThan(2);

    const hits = await runtime.search('s1', 'gamma kernel');
    expect(hits.map((h) => h.id)).toEqual(['a2']);
    expect((await runtime.search('s1', 'alpha')).map((h) => h.id)).toEqual([
      'u1',
    ]);

    const after = await runtime.project('s1');
    expect(after.summary.roundCount).toBe(1);
    expect(after.surface.messages.some((m) => m.id === 'a2')).toBe(true);

    const cp = await runtime.checkpoint('s1', {
      checkpointId: 'cp-rt',
      createdAt: 1,
    });
    expect(cp.messages.some((m) => m.id === 'a2')).toBe(true);

    await runtime.flushAll();
    await runtime.close();
    // 关闭后句柄释放，外部写者可重新打开
    const external = await port.openForWrite('s1');
    await external.close();
  });

  test('策略 off ⇒ append 返回 FACT_SOURCE_LEGACY 且不写入', async () => {
    const root = newRoot();
    const { runtime } = await setup(root);
    const result = await runtime.append('s1', {
      type: 'assistant/text',
      time: 1700000000003,
      data: { content: 'should not write', messageId: 'a2' },
      schemaVersion: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(KERNEL_RUNTIME_REASON.factSourceLegacy);
    }
    const events = await runtime.readAllEvents('s1');
    expect(
      events.some(
        (e) =>
          e.type === 'assistant/text' &&
          (e.data as { messageId?: string }).messageId === 'a2'
      )
    ).toBe(false);
    await runtime.close();
  });

  test('首次写入成功后标记 switched：旧投影失配不再阻断后续写入', async () => {
    const root = newRoot();
    const { store, runtime, legacyPath } = await setup(root);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });
    const scope1 = await runtime.append('s1', {
      type: 'assistant/text',
      time: 1700000000003,
      data: { content: 'switch me', messageId: 'a2' },
      schemaVersion: 1,
    });
    expect(scope1.ok).toBe(true);
    // 旧投影未更新 ⇒ 影子必然失配，但会话已 switched
    writeFileSync(
      legacyPath,
      `${JSON.stringify({
        id: 'u1',
        role: 'user',
        content: 'stale legacy',
        timestamp: 1,
      })}\n`,
      'utf-8'
    );
    const second = await runtime.append('s1', {
      type: 'assistant/text',
      time: 1700000000004,
      data: { content: 'still kernel', messageId: 'a3' },
      schemaVersion: 1,
    });
    expect(second.ok).toBe(true);
    const persisted = await store.load();
    expect(persisted.switched).toContain('s1');
    expect(persisted.disableList).toEqual([]);
    await runtime.close();
  });

  test('默认启用不变量校验：重复 turn/start 被拒且不落盘', async () => {
    const root = newRoot();
    const { runtime, store } = await setup(root);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const first = await runtime.append(
      's-new',
      {
        type: 'turn/start',
        time: 1700000000001,
        data: { turn: 1 },
        schemaVersion: 1,
      },
      { isNewSession: true }
    );
    expect(first.ok).toBe(true);
    const bad = await runtime.append(
      's-new',
      {
        type: 'turn/start',
        time: 1700000000002,
        data: { turn: 1 },
        schemaVersion: 1,
      },
      { isNewSession: true }
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('SESSION_INVARIANT_VIOLATION');
    const events = await runtime.readAllEvents('s-new');
    expect(events.map((e) => e.type)).toEqual(['turn/start']);
    await runtime.close();
  });

  test('readMessages 派生消息；delete 释放句柄、清缓存并删除内核数据', async () => {
    const root = newRoot();
    const { port, store, runtime } = await setup(root);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });
    await runtime.append(
      's1',
      {
        type: 'assistant/text',
        time: 1700000000003,
        data: { content: 'gamma kernel', messageId: 'a2' },
        schemaVersion: 1,
      },
      {}
    );
    const messages = await runtime.readMessages('s1');
    expect(messages.map((m) => [m.id, m.role, m.content])).toEqual([
      ['u1', 'user', 'hello alpha'],
      ['a1', 'assistant', 'world beta'],
      ['a2', 'assistant', 'gamma kernel'],
    ]);

    // 预热缓存后删除
    await runtime.project('s1');
    await runtime.delete('s1');
    expect((await port.list()).some((s) => s.sessionId === 's1')).toBe(false);
    await expect(runtime.readAllEvents('s1')).rejects.toThrow();
    await expect(runtime.project('s1')).rejects.toThrow();
    // 句柄已释放：外部可重新打开（创建空会话）
    const reopened = await port.openForWrite('s1');
    await reopened.close();
    await runtime.close();
  });

  test('recover 修复打开 turn 并刷新投影缓存', async () => {
    const root = newRoot();
    const { port, runtime } = await setup(root);
    const handle = await port.openForWrite('s-orphan');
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

    const before = await runtime.project('s-orphan');
    expect(before.summary.openTurnId).toBe(1);

    const rec = await runtime.recover('s-orphan', { now: 100 });
    expect(rec).toMatchObject({ planned: 1, appended: 1 });
    const after = await runtime.project('s-orphan');
    expect(after.summary.openTurnId).toBeNull();
    await runtime.close();
  });
});
