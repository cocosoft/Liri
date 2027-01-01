/**
 * Phase P1：真实 session-kernel 会话日志的只读回放校验。
 *
 * 不写盘、不修改事件/快照；对比冷派生（surface + canonical digest）、
 * legacy 导出（KernelLegacyExport）与目录投影（catalog messageCount/roundCount）。
 */
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
import type { LiriEvent } from '../types/events';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import { exportKernelEventsToLegacyMessages } from './KernelLegacyExport';
import { projectKernelSessionById } from './SessionCatalogProjection';
import {
  computeCanonicalSessionDigest,
  type CanonicalSessionDigest,
} from './SessionCanonicalDigest';
import type { SessionProjectionOverlay } from './SessionMessageProjectionOverlay';

export interface SessionTraceReplayIssue {
  field: string;
  cold: unknown;
  observed: unknown;
  source: 'legacy-export' | 'catalog' | 'stats';
}

export interface SessionTraceReplayReport {
  sessionId: string;
  ok: boolean;
  eventCount: number;
  lastSeq: number;
  coldMessageCount: number;
  legacyExportMessageCount: number;
  coldDigest: CanonicalSessionDigest;
  catalog: {
    found: boolean;
    messageCount?: number;
    roundCount?: number;
    status?: string;
    title?: string;
  };
  issues: SessionTraceReplayIssue[];
  readOnly: true;
}

export async function replayKernelSessionTrace(options: {
  port: SessionPersistencePort;
  sessionId: string;
  overlay?: SessionProjectionOverlay | null;
}): Promise<SessionTraceReplayReport> {
  const { port, sessionId } = options;
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) events.push(event);
  } finally {
    await reader.close();
  }
  const surface = deriveSessionSurface(events, options.overlay ?? null);
  const coldMeessages = surface.messages;
  const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
  const coldDigest = computeCanonicalSessionDigest({
    sessionId,
    generation: 1,
    lastSeq,
    eventCount: events.length,
    messages: coldMeessages as unknown as Array<{ role: string }>,
  });
  const legacyMessages = exportKernelEventsToLegacyMessages(
    events,
    options.overlay ?? null
  );
  const catalog = await projectKernelSessionById(port, sessionId, {
    overlayForSession: async () => options.overlay ?? null,
  });
  const issues: SessionTraceReplayIssue[] = [];
  if (legacyMessages.length !== coldMeessages.length) {
    issues.push({
      field: 'messageCount',
      cold: coldMeessages.length,
      observed: legacyMessages.length,
      source: 'legacy-export',
    });
  }
  if (!catalog) {
    issues.push({
      field: 'catalog',
      cold: 'present',
      observed: 'missing',
      source: 'catalog',
    });
  } else {
    const messageCount = catalog.metadata.messageCount;
    const roundCount = catalog.metadata.roundCount;
    if (messageCount !== undefined && messageCount !== coldMeessages.length) {
      issues.push({
        field: 'catalog.messageCount',
        cold: coldMeessages.length,
        observed: messageCount,
        source: 'catalog',
      });
    }
    if (roundCount !== undefined) {
      const turnStarts = events.filter((e) => e.type === 'turn/start').length;
      if (roundCount > turnStarts && turnStarts > 0) {
        issues.push({
          field: 'catalog.roundCount',
          cold: turnStarts,
          observed: roundCount,
          source: 'catalog',
        });
      }
    }
  }
  return {
    sessionId,
    ok: issues.length === 0,
    eventCount: events.length,
    lastSeq,
    coldMessageCount: coldMeessages.length,
    legacyExportMessageCount: legacyMessages.length,
    coldDigest,
    catalog: {
      found: Boolean(catalog),
      ...(catalog?.metadata.messageCount !== undefined
        ? { messageCount: catalog.metadata.messageCount }
        : {}),
      ...(catalog?.metadata.roundCount !== undefined
        ? { roundCount: catalog.metadata.roundCount }
        : {}),
      ...(catalog?.status !== undefined ? { status: String(catalog.status) } : {}),
      ...(catalog?.title !== undefined ? { title: catalog.title } : {}),
    },
    issues,
    readOnly: true,
  };
}
