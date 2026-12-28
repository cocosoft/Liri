/**
 * 旧会话目录布局发现（兼容两类真实布局）：
 * - 扁平测试布局：<sessionsRoot>/<sessionId>/{messages,events}.jsonl
 * - 生产 hash 分桶：<sessionsRoot>/<worktreeHash>/<sessionId>/{messages,events}.jsonl
 *
 * 忽略隐藏目录、备份根（`_` 前缀）与非 session_ 子目录，避免把 .trash/夹具备份当会话。
 */
import fs from 'fs/promises';
import path from 'path';

export interface LegacySessionSource {
  sessionId: string;
  hashDir: string;
  sessionDir: string;
  messagesFilePath: string;
  eventsFilePath: string;
  hasMessages: boolean;
  hasEvents: boolean;
}

export interface LegacySessionListOptions {
  /** 是否把空会话目录（无 messages/events 文件）也纳入结果（清理/盘点用） */
  includeEmpty?: boolean;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function describeSessionDir(
  sessionId: string,
  hashDir: string,
  sessionDir: string
): Promise<LegacySessionSource | null> {
  const messagesFilePath = path.join(sessionDir, 'messages.jsonl');
  const eventsFilePath = path.join(sessionDir, 'events.jsonl');
  const [hasMessages, hasEvents] = await Promise.all([
    isFile(messagesFilePath),
    isFile(eventsFilePath),
  ]);
  if (!hasMessages && !hasEvents) return null;
  return {
    sessionId,
    hashDir,
    sessionDir,
    messagesFilePath,
    eventsFilePath,
    hasMessages,
    hasEvents,
  };
}

export async function listLegacySessionSources(
  legacySessionsDir: string,
  options: LegacySessionListOptions = {}
): Promise<LegacySessionSource[]> {
  let entries: Array<{ isDirectory(): boolean; name: string }>;
  try {
    entries = await fs.readdir(legacySessionsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const sources: LegacySessionSource[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    if (entry.name === 'pid') continue;
    const dir = path.join(legacySessionsDir, entry.name);
    let children: Array<{ isDirectory(): boolean; name: string }>;
    try {
      children = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const sessionChildren = children.filter(
      (child) => child.isDirectory() && child.name.startsWith('session_')
    );
    const isBucket =
      sessionChildren.length > 0 ||
      children.some(
        (child) =>
          child.isDirectory() &&
          (child.name === '.trash' ||
            child.name === 'pid' ||
            child.name === '.writer')
      ) ||
      /^[0-9a-f]{8}$/.test(entry.name);
    if (isBucket) {
      for (const child of sessionChildren) {
        const childDir = path.join(dir, child.name);
        const described = await describeSessionDir(
          child.name,
          entry.name,
          childDir
        );
        if (described) {
          sources.push(described);
        } else if (options.includeEmpty === true) {
          sources.push({
            sessionId: child.name,
            hashDir: entry.name,
            sessionDir: childDir,
            messagesFilePath: path.join(childDir, 'messages.jsonl'),
            eventsFilePath: path.join(childDir, 'events.jsonl'),
            hasMessages: false,
            hasEvents: false,
          });
        }
      }
      continue;
    }
    const direct = await describeSessionDir(entry.name, '', dir);
    if (direct) {
      sources.push(direct);
    } else {
      // 扁平布局下允许空/缺文件会话目录存在，由 shadow/inventory 报 missing-legacy
      sources.push({
        sessionId: entry.name,
        hashDir: '',
        sessionDir: dir,
        messagesFilePath: path.join(dir, 'messages.jsonl'),
        eventsFilePath: path.join(dir, 'events.jsonl'),
        hasMessages: false,
        hasEvents: false,
      });
    }
  }
  return sources.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}
