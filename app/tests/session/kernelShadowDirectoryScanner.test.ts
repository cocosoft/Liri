/**
 * 阶段 P3：旧会话目录批量只读影子扫描测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import { scanLegacySessionsDirectoryShadow } from '@modules/session/kernel/SessionShadowScanner';
import { migrateLegacyEventsToKernel } from '@modules/session/kernel/LegacyEventsMigration';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-shadow-dir-'));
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

function writeLegacy(dir: string, sessionId: string, content: string): string {
  const sessionDir = join(dir, sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, 'messages.jsonl');
  writeFileSync(file, content, 'utf-8');
  return file;
}

describe('旧会话目录批量影子扫描（P3）', () => {
  test('汇总 ok/mismatch/missing，且扫描不修改或创建内核目录', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));

    const okPath = writeLegacy(legacyDir, 's-ok', `${lines.join('\n')}\n`);
    const mismatchPath = writeLegacy(
      legacyDir,
      's-mismatch',
      `${lines.join('\n')}\n`
    );
    writeLegacy(legacyDir, 's-unmigrated', `${lines.join('\n')}\n`);
    mkdirSync(join(legacyDir, 's-dir-missing-file'), { recursive: true });
    mkdirSync(join(legacyDir, '.hidden'), { recursive: true });
    mkdirSync(join(legacyDir, 'pid'), { recursive: true });
    writeFileSync(join(legacyDir, 'pid', 's-ok.pid'), '12345', 'utf-8');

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
    // 篡改 mismatch 会话旧投影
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

    const beforeKernel = await port.list();
    const report = await scanLegacySessionsDirectoryShadow({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(report.total).toBe(4);
    expect(report.okCount).toBe(1);
    expect(report.mismatchCount).toBe(1);
    expect(report.missingCount).toBe(2);
    const byId = Object.fromEntries(
      report.results.map((r) => [r.sessionId, r])
    );
    expect(byId['s-ok'].status).toBe('compared');
    expect(byId['s-ok'].ok).toBe(true);
    expect(byId['s-mismatch'].status).toBe('compared');
    expect(byId['s-mismatch'].ok).toBe(false);
    expect(byId['s-unmigrated'].status).toBe('missing-kernel');
    expect(byId['s-dir-missing-file'].status).toBe('missing-legacy');
    expect(report.results.map((r) => r.sessionId)).toEqual([
      's-dir-missing-file',
      's-mismatch',
      's-ok',
      's-unmigrated',
    ]);

    // 仅只读扫描：内核会话清单不变
    expect(await port.list()).toEqual(beforeKernel);
  });

  test('v1 events.jsonl 会话自动识别为旧源并完成影子对比', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const sessionDir = join(legacyDir, 's-v1');
    mkdirSync(sessionDir, { recursive: true });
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
    const eventsPath = join(sessionDir, 'events.jsonl');
    writeFileSync(
      eventsPath,
      `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf-8'
    );
    await migrateLegacyEventsToKernel({
      legacyFilePath: eventsPath,
      sessionId: 's-v1',
      port,
    });

    const report = await scanLegacySessionsDirectoryShadow({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(report.total).toBe(1);
    expect(report.okCount).toBe(1);
    expect(report.results[0]).toMatchObject({
      sessionId: 's-v1',
      status: 'compared',
      ok: true,
    });
    expect(report.results[0].legacyPath.endsWith('events.jsonl')).toBe(true);
    expect(report.results[0].legacyMessages).toBe(2);
  });

  test('不存在的旧目录返回空汇总', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const report = await scanLegacySessionsDirectoryShadow({
      legacySessionsDir: join(root, 'no-such-dir'),
      port,
    });
    expect(report).toEqual({
      total: 0,
      okCount: 0,
      mismatchCount: 0,
      missingCount: 0,
      results: [],
    });
  });
});
