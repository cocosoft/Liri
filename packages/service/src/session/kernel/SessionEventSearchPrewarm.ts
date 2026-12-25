import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '../types/events';
import { filterGlobalSearchSessions } from './SessionGlobalEventSearch';
import { SessionEventLogSearchIndex } from './SessionEventLogSearchIndex';
import type { SessionEventLogSearchIndexSnapshot } from './SessionEventLogSearchIndex';
import type { SessionLogPersistentCache } from './SessionLogPersistentCache';

const logger = getLogger('session:kernel:event-search-prewarm');

export interface PrewarmSessionSummary {
  id: string;
  title?: string;
  metadata?: Record<string, unknown> | null;
  archivedAt?: unknown;
}

export interface PrewarmCoreApiPort {
  listSessions(): Promise<readonly PrewarmSessionSummary[]>;
  getSessionObservation(
    sessionId: string
  ): Promise<{
    observation: {
      generation: number;
      lastSeq: number;
      eventCount: number;
    };
  } | null>;
  getSessionEvents(
    sessionId: string,
    options?: { limit?: number }
  ): Promise<{ events: readonly LiriEvent[] }>;
}

export interface SessionEventSearchPrewarmOptions {
  concurrency?: number;
  maxSessions?: number;
}

export interface SessionEventSearchPrewarmReport {
  candidates: number;
  scanned: number;
  alreadyCached: number;
  warmed: number;
  skippedEmpty: number;
  failed: number;
}

/**
 * 2026-12-25：跨会话事件搜索索引后台预热（只写派生缓存，不改变事实源）。
 * 默认排除归档会话；单会话失败只告警跳过，不阻断其余预热。
 */
export async function prewarmSessionEventSearchIndexes(
  core: PrewarmCoreApiPort,
  cache: SessionLogPersistentCache<SessionEventLogSearchIndexSnapshot>,
  options: SessionEventSearchPrewarmOptions = {}
): Promise<SessionEventSearchPrewarmReport> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, 8));
  const maxSessions = Math.max(1, options.maxSessions ?? 300);
  const filtered = filterGlobalSearchSessions(await core.listSessions(), {});
  const targets = filtered.sessions.slice(0, maxSessions);
  const report: SessionEventSearchPrewarmReport = {
    candidates: targets.length,
    scanned: 0,
    alreadyCached: 0,
    warmed: 0,
    skippedEmpty: 0,
    failed: 0,
  };
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= targets.length) return;
      const session = targets[idx];
      try {
        const obsPayload = await core.getSessionObservation(session.id);
        if (!obsPayload || obsPayload.observation.eventCount === 0) {
          report.skippedEmpty += 1;
          continue;
        }
        report.scanned += 1;
        const observation = obsPayload.observation;
        const identity = {
          sessionId: session.id,
          generation: observation.generation,
          lastSeq: observation.lastSeq,
          eventCount: observation.eventCount,
        };
        const cached = await cache.get('event-search', identity);
        if (cached) {
          report.alreadyCached += 1;
          continue;
        }
        const { events } = await core.getSessionEvents(session.id, {
          limit: 1_000_000_000,
        });
        const index = new SessionEventLogSearchIndex(
          events,
          observation.generation
        );
        const fullIdentity = {
          sessionId: session.id,
          generation: observation.generation,
          lastSeq:
            events.length > 0 ? events[events.length - 1].seq : 0,
          eventCount: events.length,
        };
        await cache.set('event-search', fullIdentity, index.toSnapshot());
        report.warmed += 1;
      } catch (err) {
        report.failed += 1;
        logger.warn('跨会话搜索预热：单会话跳过', {
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, () =>
      worker()
    )
  );
  return report;
}
