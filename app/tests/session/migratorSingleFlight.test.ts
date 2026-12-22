/**
 * P1-11：同一会话迁移单飞；并发调用不得删除/重写对方 events；持有锁文件时保守跳过。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveLegacySessionsDir } from '@openliri/infra/environment';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { MessageToEventMigrator } from '@modules/session/storage/MessageToEventMigrator';

let dataDir: string;
let prevDataDir: string | undefined;

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

function setup(sessionId: string) {
  prevDataDir = process.env.LIRI_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'migrator-sf-'));
  process.env.LIRI_DATA_DIR = dataDir;
  const root = resolveLegacySessionsDir();
  const dir = join(root, 'default', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'messages.jsonl'),
    JSON.stringify({
      id: 'm1',
      role: 'user',
      content: 'hello',
      timestamp: 1700000000000,
    }) + '\n',
    'utf-8'
  );
  const log = new EventLogStorage(sessionId, 'default', root);
  return { dir, log };
}

describe('MessageToEventMigrator 并发单飞（P1-11）', () => {
  it('同一会话两个实例并发 migrate 只执行一次 appendBatch', async () => {
    const sessionId = 'sf-sess';
    const { log } = setup(sessionId);
    const origAppendBatch = log.appendBatch.bind(log);
    let calls = 0;
    log.appendBatch = async (events) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return origAppendBatch(events);
    };
    const a = new MessageToEventMigrator(log, sessionId, 'default');
    const b = new MessageToEventMigrator(log, sessionId, 'default');

    const [ra, rb] = await Promise.all([a.migrate(), b.migrate()]);

    expect(calls).toBe(1);
    expect(ra.generated).toBeGreaterThan(0);
    expect(rb.generated).toBe(ra.generated);
  });

  it('另一进程持有 .migrate.lock ⇒ 不清理/不写 events，锁文件保留', async () => {
    const sessionId = 'locked-sess';
    const { dir, log } = setup(sessionId);
    const lockPath = join(dir, '.migrate.lock');
    writeFileSync(lockPath, 'busy', 'utf-8');
    const a = new MessageToEventMigrator(log, sessionId, 'default');

    const r = await a.migrate();

    expect(r.generated).toBe(0);
    expect(existsSync(join(dir, 'events.jsonl'))).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });
});
