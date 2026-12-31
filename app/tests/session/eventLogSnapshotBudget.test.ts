/**
 * EventLog 快照内存预算：热窗口有界，且派生读取（excludeTypes）不构建快照。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import type { LiriEvent } from '@modules/session/types/events';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

function makeLine(seq: number, type: LiriEvent['type'], data: unknown): string {
  return (
    JSON.stringify({
      type,
      schemaVersion: 1,
      seq,
      time: 1700000000000 + seq,
      sessionId: 's-budget',
      data,
    }) + '\n'
  );
}

describe('EventLogStorage 快照内存预算', () => {
  test('默认热窗口有界（<= 2000 事件），首读仍返回完整前缀', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evtlog-budget-'));
    dirs.push(root);
    const sd = join(root, 'default', 's-budget');
    mkdirSync(sd, { recursive: true });
    const lines: string[] = [];
    for (let seq = 1; seq <= 2500; seq += 1) {
      lines.push(
        makeLine(seq, 'user/message', {
          content: `m${seq}`,
          messageId: `u${seq}`,
        })
      );
    }
    writeFileSync(join(sd, 'events.jsonl'), lines.join(''), 'utf-8');
    const log = new EventLogStorage('s-budget', 'default', root);
    const first = await log.read({ limit: 10 });
    expect(first.map((e) => e.seq)).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 1)
    );
    const snapshot = (
      log as unknown as { eventsSnapshot: LiriEvent[] | null }
    ).eventsSnapshot;
    expect(snapshot).not.toBeNull();
    expect(snapshot!.length).toBeLessThanOrEqual(2000);
  });

  test('excludeTypes 派生读取不构建快照', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evtlog-budget-excl-'));
    dirs.push(root);
    const sd = join(root, 'default', 's-excl');
    mkdirSync(sd, { recursive: true });
    writeFileSync(
      join(sd, 'events.jsonl'),
      makeLine(1, 'user/message', { content: 'hi', messageId: 'u1' }) +
        makeLine(2, 'assistant/thinking', { content: 't', messageId: 'a1' }) +
        makeLine(3, 'assistant/text', { content: 'ok', messageId: 'a1' }),
      'utf-8'
    );
    const log = new EventLogStorage('s-excl', 'default', root);
    const events = await log.read({ excludeTypes: ['assistant/thinking'] });
    expect(events.map((e) => e.seq)).toEqual([1, 3]);
    expect(
      (log as unknown as { eventsSnapshot: LiriEvent[] | null }).eventsSnapshot
    ).toBeNull();
  });
});
