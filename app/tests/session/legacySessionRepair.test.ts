/**
 * 旧会话事件日志批量崩溃修复入口（dry-run / execute）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runLegacySessionRepair } from '@modules/session/storage/LegacySessionRepair';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-session-repair-'));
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

function writeSession(
  root: string,
  hash: string,
  sid: string,
  lines: unknown[]
) {
  const dir = join(root, hash, sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'events.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf-8'
  );
}

function ev(seq: number, sid: string, type: string, data: unknown) {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId: sid,
    data,
  };
}

describe('LegacySessionRepair 批量修复入口', () => {
  test('默认 dry-run 只读；execute 才追加 request/end 与 turn/end', async () => {
    const root = newRoot();
    const sid = 'session_repair_batch';
    writeSession(root, 'hashA', sid, [
      ev(1, sid, 'turn/start', { turn: 1 }),
      ev(2, sid, 'request/start', { callSeq: 2, reason: 'chat' }),
      ev(3, sid, 'assistant/thinking', { content: 'x', messageId: 'm1' }),
    ]);
    const dry = await runLegacySessionRepair({
      sessionsRoot: root,
      sessionId: sid,
    });
    expect(dry.scanned).toBe(1);
    expect(dry.withWork).toBe(1);
    expect(dry.repaired).toBe(0);
    expect(dry.entries[0]).toMatchObject({
      sessionId: sid,
      hashDir: 'hashA',
      openTurns: [1],
      openRequests: [2],
      plannedClosers: 2,
      applied: false,
      written: 0,
    });
    const rawBefore = readFileSync(
      join(root, 'hashA', sid, 'events.jsonl'),
      'utf-8'
    );
    expect(rawBefore.trim().split('\n').length).toBe(3);

    const applied = await runLegacySessionRepair({
      sessionsRoot: root,
      sessionId: sid,
      execute: true,
    });
    expect(applied.repaired).toBe(1);
    expect(applied.entries[0]?.applied).toBe(true);
    expect(applied.entries[0]?.written).toBe(2);
    const lines = readFileSync(
      join(root, 'hashA', sid, 'events.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(
        (l) => JSON.parse(l) as { seq: number; type: string; data: unknown }
      );
    expect(lines.slice(-2).map((l) => l.type)).toEqual([
      'request/end',
      'turn/end',
    ]);
    expect(lines[3]?.data).toMatchObject({
      outcome: 'aborted',
      requestId: 2,
      turn: 1,
    });
    const again = await runLegacySessionRepair({ sessionsRoot: root });
    expect(again.withWork).toBe(0);
    expect(again.entries[0]?.plannedClosers).toBe(0);
  });
});
