/**
 * 生产 hash 分桶布局：迁移 inventory / 批量迁移 / 影子目录扫描必须发现真实会话，
 * 而不是把 hash 目录误当 sessionId 或把 .trash 当会话。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inventoryLegacySessions } from '@modules/session/kernel/LegacyMigrationBatch';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { scanLegacySessionsDirectoryShadow } from '@modules/session/kernel/SessionShadowScanner';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-hashed-layout-'));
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

function eventLine(
  seq: number,
  type: string,
  sessionId: string,
  data: Record<string, unknown>,
) {
  return JSON.stringify({
    type,
    schemaVersion: 1,
    seq,
    time: 1000 + seq,
    sessionId,
    data,
  });
}

describe('旧会话 hash 分桶布局兼容', () => {
  test('inventory 与 shadow 只发现 hash/session_*，忽略 .trash 与 _fixture 根', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'sessions');
    const hash = '57971aa3';
    const aDir = join(legacyDir, hash, 'session_a');
    const bDir = join(legacyDir, hash, 'session_b');
    const trashDir = join(legacyDir, hash, '.trash');
    const fixtureDir = join(legacyDir, '_test-fixture-backup', 'sess-x');
    mkdirSync(aDir, { recursive: true });
    mkdirSync(bDir, { recursive: true });
    mkdirSync(trashDir, { recursive: true });
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(
      join(aDir, 'events.jsonl'),
      [
        eventLine(1, 'turn/start', 'session_a', { turn: 1 }),
        eventLine(2, 'user/message', 'session_a', {
          content: 'hi',
          messageId: 'u1',
        }),
        eventLine(3, 'turn/end', 'session_a', {
          turn: 1,
          finishReason: 'stop',
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      join(bDir, 'messages.jsonl'),
      `${JSON.stringify({ id: 'm1', role: 'user', content: 'hi', timestamp: 1 })}\n`,
      'utf-8',
    );
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const inv = await inventoryLegacySessions({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(inv.total).toBe(2);
    expect(inv.items.map((i) => i.sessionId)).toEqual([
      'session_a',
      'session_b',
    ]);
    expect(inv.items[0]?.migrationSource).toBe('events');
    expect(inv.items[1]?.migrationSource).toBe('messages');

    const shadow = await scanLegacySessionsDirectoryShadow({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(shadow.total).toBe(2);
    expect(shadow.results.map((r) => r.sessionId)).toEqual([
      'session_a',
      'session_b',
    ]);
    expect(shadow.missingCount).toBe(2);
  });
});
