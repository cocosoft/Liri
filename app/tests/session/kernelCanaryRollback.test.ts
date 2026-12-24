/**
 * 阶段 P3：canary 回退编排测试。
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
  resolveSessionFactSource,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { SessionCanaryRouter } from '@modules/session/kernel/SessionCanaryRouter';
import { CANARY_GATE_REASON } from '@modules/session/kernel/SessionCanaryGate';
import { rollbackKernelSessionToLegacy } from '@modules/session/kernel/SessionCanaryRollback';
import { scanSessionShadow } from '@modules/session/kernel/SessionShadowScanner';
import { rollbackMaintenanceJournalPath } from '@modules/session/kernel/SessionMaintenanceJournal';
import { SessionAlreadyOwnedError } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-canary-rollback-'));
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
  const legacyPath = join(legacyDir, 's1.jsonl');
  writeFileSync(legacyPath, `${lines.join('\n')}\n`, 'utf-8');
  const port = new JsonlSessionPersistence(join(root, 'kernel'));
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  return { legacyDir, legacyPath, port, store };
}

describe('canary 回退编排（P3）', () => {
  test('回退：反向导出覆盖旧投影（含备份）、写 disableList、路由回旧且影子一致', async () => {
    const root = newRoot();
    const { legacyPath, port, store } = setup(root);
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

    // 篡改旧投影，模拟切内核后旧投影过时
    writeFileSync(legacyPath, `${lines[0]}\n`, 'utf-8');

    const result = await rollbackKernelSessionToLegacy({
      sessionId: 's1',
      port,
      store,
      legacyFilePath: legacyPath,
    });
    expect(result.exportedMessages).toBe(2);
    expect(result.backupPath).toContain(`${legacyPath}.bak.`);
    expect(result.backupPath).not.toBe(`${legacyPath}.bak`);
    expect(result.disableList).toEqual(['s1']);
    expect(await Bun.file(result.backupPath!).text()).toBe(`${lines[0]}\n`);
    expect(
      await Bun.file(rollbackMaintenanceJournalPath('s1', legacyPath)).exists()
    ).toBe(false);

    const exported = await Bun.file(legacyPath).text();
    expect(exported).toContain('"id":"u1"');
    expect(exported).toContain('"id":"a1"');

    const policy = await store.load();
    expect(resolveSessionFactSource(policy, 's1')).toBe(
      SESSION_FACT_SOURCE.legacy
    );
    const router = new SessionCanaryRouter({
      store,
      port,
      legacyFilePathForSession: () => legacyPath,
      autoRollbackOnMismatch: true,
    });
    const d = await router.decide('s1');
    expect(d.source).toBe(SESSION_FACT_SOURCE.legacy);
    expect(d.reason).toBe(CANARY_GATE_REASON.disabled);

    const scan = await scanSessionShadow({
      sessionId: 's1',
      legacyFilePath: legacyPath,
      port,
    });
    expect(scan.status).toBe('compared');
    expect(scan.ok).toBe(true);
  });

  test('回退导出应用 metadata 删除墓碑与消息编辑覆盖，不复活已删除消息', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy-session');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, 'messages.jsonl');
    writeFileSync(legacyPath, '', 'utf-8');
    writeFileSync(
      join(legacyDir, 'session.json'),
      JSON.stringify({
        metadata: {
          deletedMessageRanges: [{ startSeq: 3, endSeq: 3 }],
          messageOverrides: { a2: { content: 'edited answer' } },
        },
      }),
      'utf-8'
    );
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const writer = await port.openForWrite('s-overlay-rollback');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'keep me', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 3,
      data: { content: 'deleted secret', messageId: 'a1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 4,
      data: { content: 'old answer', messageId: 'a2' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'turn/end',
      time: 5,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await writer.close();
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s-overlay-rollback'],
    });

    const result = await rollbackKernelSessionToLegacy({
      sessionId: 's-overlay-rollback',
      port,
      store,
      legacyFilePath: legacyPath,
    });
    expect(result.exportedMessages).toBe(2);
    const exported = await Bun.file(legacyPath).text();
    const parsed = exported
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: string; content: string });
    expect(parsed.map((m) => m.id)).toEqual(['u1', 'a2']);
    expect(parsed.find((m) => m.id === 'u1')?.content).toBe('keep me');
    expect(parsed.find((m) => m.id === 'a2')?.content).toBe('edited answer');
    expect(exported).not.toContain('deleted secret');
  });

  test('回退同步回写旧 events.jsonl 并清理陈旧 sidecar，避免旧事件覆盖导出投影', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy-session-events');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, 'messages.jsonl');
    const legacyEventsPath = join(legacyDir, 'events.jsonl');
    writeFileSync(legacyPath, '', 'utf-8');
    // 陈旧旧事件日志（仅 1 条）与陈旧 sidecar
    writeFileSync(
      legacyEventsPath,
      `${JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1,
        sessionId: 's-events-rollback',
        data: { content: 'stale', messageId: 'old' },
      })}\n`,
      'utf-8'
    );
    writeFileSync(join(legacyDir, 'events.idx'), 'stale-idx', 'utf-8');
    writeFileSync(join(legacyDir, 'events.tail'), '1', 'utf-8');

    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const writer = await port.openForWrite('s-events-rollback');
    await writer.append({
      type: 'turn/start',
      time: 10,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 11,
      data: { content: 'fresh', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 12,
      data: { content: 'answer', messageId: 'a1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'turn/end',
      time: 13,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await writer.close();
    const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s-events-rollback'],
    });

    const result = await rollbackKernelSessionToLegacy({
      sessionId: 's-events-rollback',
      port,
      store,
      legacyFilePath: legacyPath,
    });
    expect(result.exportedEvents).toBe(4);
    expect(result.eventsOutputPath).toBe(legacyEventsPath);
    const eventsText = await Bun.file(legacyEventsPath).text();
    const parsedEvents = eventsText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { topic?: string; type: string });
    expect(parsedEvents.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'assistant/text',
      'turn/end',
    ]);
    expect(eventsText).not.toContain('stale');
    // 陈旧索引/tail 已清理
    await expect(
      Bun.file(join(legacyDir, 'events.idx')).exists()
    ).resolves.toBe(false);
    await expect(
      Bun.file(join(legacyDir, 'events.tail')).exists()
    ).resolves.toBe(false);
  });

  test('回退持独占写租约：活跃写者占用时拒绝且不改旧投影/策略；释放后可回退', async () => {
    const root = newRoot();
    const { legacyPath, port, store } = setup(root);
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
    const before = await Bun.file(legacyPath).text();
    const activeWriter = await port.openForWrite('s1');
    await activeWriter.append({
      type: 'user/message',
      time: 1700000001000,
      data: { content: 'in-flight', messageId: 'u-inflight' },
      schemaVersion: 1,
    });
    await expect(
      rollbackKernelSessionToLegacy({
        sessionId: 's1',
        port,
        store,
        legacyFilePath: legacyPath,
      })
    ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
    expect(await Bun.file(legacyPath).text()).toBe(before);
    expect((await store.load()).disableList).toEqual([]);
    await activeWriter.close();

    const result = await rollbackKernelSessionToLegacy({
      sessionId: 's1',
      port,
      store,
      legacyFilePath: legacyPath,
    });
    expect(result.disableList).toEqual(['s1']);
    const exported = await Bun.file(legacyPath).text();
    expect(exported).toContain('in-flight');
  });

  test('回退备份唯一不覆盖历史 .bak；策略失败保留 pending journal 且不改路由', async () => {
    const root = newRoot();
    const { legacyPath, port, store } = setup(root);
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
    const oldBackupPath = `${legacyPath}.bak`;
    writeFileSync(oldBackupPath, 'historical-backup', 'utf-8');
    const result = await rollbackKernelSessionToLegacy({
      sessionId: 's1',
      port,
      store,
      legacyFilePath: legacyPath,
    });
    expect(result.backupPath).not.toBe(oldBackupPath);
    expect(await Bun.file(oldBackupPath).text()).toBe('historical-backup');
    expect(result.backupPath).toContain(`${legacyPath}.bak.`);

    // 模拟策略写入失败：数据已发布但策略未改，pending journal 保留待恢复
    const root2 = newRoot();
    const setup2 = setup(root2);
    await migrateLegacyMessagesToKernel({
      legacyFilePath: setup2.legacyPath,
      sessionId: 's1',
      port: setup2.port,
    });
    await setup2.store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });
    const originalDisable = setup2.store.disableSession.bind(setup2.store);
    setup2.store.disableSession = async () => {
      throw new Error('injected policy failure');
    };
    await expect(
      rollbackKernelSessionToLegacy({
        sessionId: 's1',
        port: setup2.port,
        store: setup2.store,
        legacyFilePath: setup2.legacyPath,
      })
    ).rejects.toThrow('injected policy failure');
    expect(
      await Bun.file(
        rollbackMaintenanceJournalPath('s1', setup2.legacyPath)
      ).exists()
    ).toBe(true);
    expect((await setup2.store.load()).disableList).toEqual([]);
    setup2.store.disableSession = originalDisable;
  });

  test('删除持独占写租约、拒绝活跃写者且重复删除幂等', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelDir);
    const writer = await port.openForWrite('s-delete');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await expect(port.delete('s-delete')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
    await writer.close();
    await port.delete('s-delete');
    await port.delete('s-delete');
    expect(await port.list()).toEqual([]);
  });

  test('回退失败（内核会话不存在）不改策略、不写旧投影', async () => {
    const root = newRoot();
    const { legacyPath, port, store } = setup(root);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });
    const before = await Bun.file(legacyPath).text();
    await expect(
      rollbackKernelSessionToLegacy({
        sessionId: 's1',
        port,
        store,
        legacyFilePath: legacyPath,
      })
    ).rejects.toThrow();
    expect(await store.load()).toEqual({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
    });
    expect(await Bun.file(legacyPath).text()).toBe(before);
  });
});
