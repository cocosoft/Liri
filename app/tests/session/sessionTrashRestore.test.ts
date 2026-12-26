import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import { FileSystemUnifiedStorage } from '@modules/session/storage/FileSystemUnifiedStorage';
import {
  SessionStatus,
  SessionType,
} from '@modules/session/types/UnifiedSession';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSession(id: string): UnifiedSession {
  const now = Date.now();
  return {
    id,
    type: SessionType.CHAT,
    title: 'trash restore test',
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    status: SessionStatus.ACTIVE,
    metadata: {},
  };
}

describe('Phase 35：会话回收站 list/restore', () => {
  it('删除后可在回收站列出并恢复，消息与元数据保持可读', async () => {
    const base = mkdtempSync(join(tmpdir(), 'session-trash-'));
    dirs.push(base);
    const storage = new FileSystemUnifiedStorage({
      type: StorageType.FILESYSTEM,
      basePath: base,
    });
    const id = 'session_trash_restore_test';
    await storage.createSession(makeSession(id));
    await storage.addMessage(id, {
      id: 'm1',
      sessionId: id,
      role: 'user',
      content: 'hello trash',
      timestamp: 1,
    } as UnifiedMessage);
    await storage.deleteSession(id);
    expect(await storage.getSession(id)).toBeNull();

    const listed = await storage.listTrashSessions!();
    expect(listed.some((item) => item.sessionId === id)).toBe(true);
    const entry = listed.find((item) => item.sessionId === id)!;
    expect(entry.title).toBe('trash restore test');

    const restored = await storage.restoreTrashSession!(id);
    expect(restored.ok).toBe(true);
    const session = await storage.getSession(id);
    expect(session?.title).toBe('trash restore test');
    const messages = await storage.getMessages(id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe('hello trash');

    // 已存在会话再恢复 ⇒ already_exists，不覆盖
    const again = await storage.restoreTrashSession!(id);
    expect(again).toMatchObject({ ok: false, reason: 'already_exists' });
    await storage.close();
  });

  it('按 trashId 精确恢复较早版本，并拒绝跨会话/非法 trashId', async () => {
    const base = mkdtempSync(join(tmpdir(), 'session-trash-precise-'));
    dirs.push(base);
    const storage = new FileSystemUnifiedStorage({
      type: StorageType.FILESYSTEM,
      basePath: base,
    });
    const id = 'session_trash_precise_a';
    await storage.createSession({
      ...makeSession(id),
      title: 'v1',
    });
    await storage.addMessage(id, {
      id: 'm-v1',
      sessionId: id,
      role: 'user',
      content: 'version-one',
      timestamp: 1,
    } as UnifiedMessage);
    await storage.deleteSession(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await storage.createSession({
      ...makeSession(id),
      title: 'v2',
    });
    await storage.addMessage(id, {
      id: 'm-v2',
      sessionId: id,
      role: 'user',
      content: 'version-two',
      timestamp: 2,
    } as UnifiedMessage);
    await storage.deleteSession(id);

    const entries = (await storage.listTrashSessions!()).filter(
      (item) => item.sessionId === id
    );
    expect(entries).toHaveLength(2);
    const older = entries[1]!;
    const newer = entries[0]!;

    // 非法/跨会话 trashId 必须拒绝且不移动任何目录
    expect(await storage.restoreTrashSession!(id, '../evil')).toMatchObject({
      ok: false,
      reason: 'invalid',
    });
    expect(
      await storage.restoreTrashSession!(id, 'session_other_1790000000000')
    ).toMatchObject({ ok: false, reason: 'invalid' });
    expect(
      (await storage.listTrashSessions!()).filter((x) => x.sessionId === id)
    ).toHaveLength(2);

    const restored = await storage.restoreTrashSession!(id, older.trashId);
    expect(restored.ok).toBe(true);
    const session = await storage.getSession(id);
    expect(session?.title).toBe('v1');
    const messages = await storage.getMessages(id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe('version-one');

    // 新版本仍留在回收站
    const remaining = (await storage.listTrashSessions!()).filter(
      (item) => item.sessionId === id
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.trashId).toBe(newer.trashId);
    await storage.close();
  });
});
