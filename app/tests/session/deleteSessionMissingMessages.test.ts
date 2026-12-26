import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';
import type { StructuredLogEntry } from '@openliri/infra/monitoring/logs/types';
import { SessionGateway } from '@modules/session/SessionGateway';
import { StorageType } from '@modules/session/storage/UnifiedStorage';

const gateways: SessionGateway[] = [];
const dirs: string[] = [];

function findSessionDir(root: string, sessionId: string): string | null {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === sessionId) return full;
      const nested = findSessionDir(full, sessionId);
      if (nested) return nested;
    }
  }
  return null;
}
void findSessionDir;

afterEach(async () => {
  for (const gw of gateways.splice(0)) {
    try {
      await gw.close();
    } catch {
      // 清理失败不影响断言
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.LIRI_DATA_DIR;
});

describe('Phase 34：删除缺消息文件的空会话不产生读取告警', () => {
  it('仅含 session.json 的会话 deleteSession 不落 loadMessages warn', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'delete-missing-msgs-'));
    dirs.push(dataDir);
    process.env.LIRI_DATA_DIR = dataDir;
    const basePath = join(dataDir, 'sessions', 'testhash');
    const creator = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath },
    });
    gateways.push(creator);
    const session = await creator.createSession({
      id: 'sess-missing-messages',
      title: 'missing messages',
    });
    const sessionDir = join(basePath, session.id);
    expect(existsSync(sessionDir)).toBe(true);
    const messagesPath = join(sessionDir, 'messages.jsonl');
    if (existsSync(messagesPath)) rmSync(messagesPath, { force: true });
    expect(existsSync(messagesPath)).toBe(false);
    // 新网关 ⇒ 消息缓存为空 ⇒ 删除前的 getMessages 会实际读盘（生产中跨进程即此态）
    const gw = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath },
    });
    gateways.push(gw);

    const entries: StructuredLogEntry[] = [];
    const stop = addLogHandler((entry) => entries.push(entry));
    try {
      await gw.deleteSession(session.id);
    } finally {
      stop();
    }
    const loadWarnings = entries.filter(
      (e) =>
        e.module === 'session:storage:FileSystemUnifiedStorage' &&
        e.message === 'loadMessages:读取消息文件失败'
    );
    expect(loadWarnings).toHaveLength(0);
    expect(existsSync(sessionDir)).toBe(false);
  });
});
