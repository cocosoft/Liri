/**
 * 阶段 P3（2026-12-22）：内核消息全文搜索投影。
 *
 * 从事件派生消息面构建按会话搜索索引（`SessionEventSearchIndex`），输出与旧 FTS
 * 兼容的 `FTSSearchResult` 文档结构；全程只读，不写索引。
 */
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
import { SessionNotFoundError } from '../contracts/sessionPersistenceContract';
import type { LiriEvent } from '../types/events';
import type {
  FTSSearchMeta,
  FTSSearchResult,
} from '../persistence/ftsTypes';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import { SessionEventSearchIndex } from './SessionEventSearchIndex';
import type { SessionProjectionOverlay } from './SessionMessageProjectionOverlay';

export interface KernelMessageSearchOptions {
  sessionId?: string;
  limit?: number;
  allowedSessionIds?: Set<string>;
  /** 可选：按会话读取旧 metadata 读时投影覆盖（删除墓碑/消息编辑） */
  overlayForSession?: (
    sessionId: string
  ) => Promise<SessionProjectionOverlay | null>;
  /** 可选：仅纳入满足条件的会话（false = 已回退/非内核事实源） */
  sessionFilter?: (sessionId: string) => Promise<boolean>;
}

export interface KernelMessageSearchReport {
  results: FTSSearchResult[];
  meta: FTSSearchMeta;
}

async function readEvents(
  port: SessionPersistencePort,
  sessionId: string
): Promise<LiriEvent[] | null> {
  try {
    const reader = await port.openReadOnly(sessionId);
    const events: LiriEvent[] = [];
    try {
      for await (const event of reader.readAll()) events.push(event);
    } finally {
      await reader.close();
    }
    return events;
  } catch (err) {
    if (err instanceof SessionNotFoundError) return null;
    throw err;
  }
}

export async function searchKernelMessages(
  port: SessionPersistencePort,
  query: string,
  options: KernelMessageSearchOptions = {}
): Promise<KernelMessageSearchReport> {
  const meta: FTSSearchMeta = { skippedShards: 0, timedOut: false };
  if (!query.trim()) return { results: [], meta };

  const listed = await port.list();
  const results: FTSSearchResult[] = [];
  const seen = new Set<string>();
  for (const item of listed) {
    if (options.sessionId && item.sessionId !== options.sessionId) continue;
    if (
      options.allowedSessionIds &&
      !options.allowedSessionIds.has(item.sessionId)
    ) {
      continue;
    }
    if (
      options.sessionFilter &&
      !(await options.sessionFilter(item.sessionId))
    ) {
      continue;
    }
    const events = await readEvents(port, item.sessionId);
    if (events === null || events.length === 0) continue;
    const overlay = (await options.overlayForSession?.(item.sessionId)) ?? null;
    const index = new SessionEventSearchIndex(events, overlay);
    const hits = index.search(
      query,
      options.limit && options.limit > 0 ? { limit: options.limit } : {}
    );
    const messages = deriveSessionSurface(events, overlay).messages;
    const messageById = new Map(messages.map((m) => [m.id, m]));
    for (const hit of hits) {
      const key = `${item.sessionId}:${hit.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const message = messageById.get(hit.id);
      results.push({
        document: {
          id: `msg_${hit.id}`,
          title: '',
          content: hit.content,
          category: 'message',
          timestamp: hit.timestamp,
          metadata: {
            messageId: hit.id,
            sessionId: item.sessionId,
            role: hit.role,
            ...(message?.metadata ? message.metadata : {}),
          },
        },
        score: hit.score,
        snippet: hit.content.slice(0, 200),
      });
    }
  }
  results.sort(
    (a, b) =>
      b.score - a.score ||
      a.document.timestamp - b.document.timestamp ||
      a.document.id.localeCompare(b.document.id)
  );
  const limited =
    options.limit && options.limit > 0
      ? results.slice(0, options.limit)
      : results;
  return { results: limited, meta };
}
