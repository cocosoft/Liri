/**
 * FileSystemUnifiedStorage 会话目录扫描（v0.5.0：单 basePath，无历史分区聚合）。
 */
import fs from 'fs/promises';
import type { Dirent } from 'fs';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { UnifiedSession } from '../types/UnifiedSession.js';

const logger = getLogger('session:storage:FileSystemUnifiedStorage');

export interface PartitionStorageHost {
  basePath: string;
  sessions: Map<string, UnifiedSession>;
  partitionRootCache: {
    get(key: string): string | undefined;
    set(key: string, value: string): unknown;
  };
  sessionDir(basePath: string, sessionId: string): string;
  sessionFilePath(basePath: string, sessionId: string): string;
}

/**
 * 扫描会话目录，加载各 session_* 目录内的 session.json 到内存。
 */
export async function scanPartition(
  host: PartitionStorageHost,
  root: string
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionId = entry.name;
    if (sessionId.startsWith('.') || sessionId === 'pid') continue;
    const filePath = host.sessionFilePath(root, sessionId);
    try {
      const data = await fs.readFile(filePath, 'utf-8');
      const session: UnifiedSession = JSON.parse(data);
      host.sessions.set(sessionId, session);
      host.partitionRootCache.set(sessionId, root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        logger.debug('跳过僵尸会话目录（session.json 不存在）', {
          sessionId,
          filePath,
        });
        continue;
      }
      logger.warn('会话文件损坏，隔离到 .corrupt/', {
        sessionId,
        filePath,
        error: String(err),
        errorName: (err as Error)?.name,
        errorCode: (err as NodeJS.ErrnoException)?.code,
      });
      try {
        const corruptDir = path.join(root, '.corrupt', sessionId);
        await fs.rename(host.sessionDir(root, sessionId), corruptDir);
      } catch (renameErr) {
        logger.warn('隔离损坏会话目录失败', {
          sessionId,
          error: String(renameErr),
          errorCode: (renameErr as NodeJS.ErrnoException)?.code,
        });
      }
    }
  }
}
