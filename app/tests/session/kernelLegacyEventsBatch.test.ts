/**
 * 阶段 P3：旧 v1 events.jsonl 纳入批量 inventory/迁移/影子/预检测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  inventoryLegacySessions,
  migrateLegacySessionsBatch,
} from '@modules/session/kernel/LegacyMigrationBatch';
import { scanSessionShadow } from '@modules/session/kernel/SessionShadowScanner';
import { DEFAULT_SESSION_CANARY_POLICY } from '@modules/session/kernel/SessionCanaryPolicy';
import { buildSessionMigrationPreflight } from '@modules/session/kernel/SessionMigrationPreflight';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-v1-batch-'));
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

const events = [
  {
    type: 'turn/start',
    seq: 1,
    time: 1700000000001,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { turn: 1 },
  },
  {
    type: 'user/message',
    seq: 2,
    time: 1700000000002,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { content: 'hello', messageId: 'u1' },
  },
  {
    type: 'assistant/text',
    seq: 3,
    time: 1700000000003,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { content: 'world', messageId: 'a1' },
  },
  {
    type: 'turn/end',
    seq: 4,
    time: 1700000000004,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { turn: 1, finishReason: 'stop' },
  },
];

function writeSession(dir: string, id: string, lines: unknown[]) {
  const sessionDir = join(dir, id);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'events.jsonl'),
    `${lines
      .map((l) => (typeof l === 'string' ? l : JSON.stringify(l)))
      .join('\n')}\n`,
    'utf-8'
  );
}

describe('v1 events.jsonl 批量迁移/影子/预检（P3）', () => {
  test('inventory 识别 events 源；批量 dry-run/execute；影子一致；预检可切换', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    writeSession(legacyDir, 's-v1', events);
    writeSession(legacyDir, 's-v1-lossy', [events[0], '{bad']);

    const inv = await inventoryLegacySessions({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(inv.total).toBe(2);
    expect(inv.ready).toBe(2);
    expect(inv.lossy).toBe(1);
    const byId = Object.fromEntries(inv.items.map((i) => [i.sessionId, i]));
    expect(byId['s-v1']).toMatchObject({
      status: 'ready',
      migrationSource: 'events',
      legacyEvents: 4,
      legacyMessages: 0,
      badLines: 0,
      estimatedLossy: false,
    });
    expect(byId['s-v1'].legacyFilePath.endsWith('events.jsonl')).toBe(true);
    expect(byId['s-v1-lossy'].estimatedLossy).toBe(true);

    const dry = await migrateLegacySessionsBatch({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(dry.wouldMigrate).toBe(2);
    expect(dry.migrated).toBe(0);

    const run = await migrateLegacySessionsBatch({
      legacySessionsDir: legacyDir,
      port,
      execute: true,
    });
    expect(run.migrated).toBe(2);
    expect(run.lossy).toBe(1);

    const shadow = await scanSessionShadow({
      sessionId: 's-v1',
      legacyFilePath: byId['s-v1'].legacyFilePath,
      port,
    });
    expect(shadow.status).toBe('compared');
    expect(shadow.ok).toBe(true);
    expect(shadow.legacyMessages).toBe(2);

    const preflight = await buildSessionMigrationPreflight({
      legacySessionsDir: legacyDir,
      port,
      policy: { ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' },
    });
    expect(preflight.canSwitch).toBe(1);
    expect(preflight.items.find((i) => i.sessionId === 's-v1')?.action).toBe(
      'can-switch'
    );
  });
});
