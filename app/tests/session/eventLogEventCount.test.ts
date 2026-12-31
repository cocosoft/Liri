/**
 * EventLogStorage.getEventCount：轻量事件计数（不构建完整事件快照/对象数组）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';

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

function line(seq: number, content: string): string {
  return (
    JSON.stringify({
      type: 'user/message',
      schemaVersion: 1,
      seq,
      time: 1700000000000 + seq,
      sessionId: 's-count',
      data: { content, messageId: `u${seq}` },
    }) + '\n'
  );
}

describe('EventLogStorage.getEventCount', () => {
  test('统计有效事件条数并在 append 后更新', async () => {
    const root = mkdtempSync(join(tmpdir(), 'event-count-'));
    dirs.push(root);
    const sessionDir = join(root, 'default', 's-count');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'events.jsonl'),
      line(1, 'a') + line(2, 'b') + line(3, 'c'),
      'utf-8'
    );
    const log = new EventLogStorage('s-count', 'default', root);
    expect(await log.getEventCount()).toBe(3);
    expect(await log.getEventCount()).toBe(3);

    const append = await log.append({
      type: 'assistant/text',
      schemaVersion: 1,
      seq: 0,
      time: 1700000000004,
      sessionId: 's-count',
      data: { content: 'd', messageId: 'a4' } as never,
    });
    expect(append.ok).toBe(true);
    expect(await log.getEventCount()).toBe(4);
  });

  test('空日志与不存在日志返回 0', async () => {
    const root = mkdtempSync(join(tmpdir(), 'event-count-empty-'));
    dirs.push(root);
    expect(
      await new EventLogStorage('s-missing', 'default', root).getEventCount()
    ).toBe(0);
    const sessionDir = join(root, 'default', 's-empty');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'events.jsonl'), '', 'utf-8');
    expect(
      await new EventLogStorage('s-empty', 'default', root).getEventCount()
    ).toBe(0);
  });
});
