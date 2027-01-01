/**
 * Phase P2：lite 会话列表查询/作用域/归档/分区/分页下推到网关层。
 * 与 HTTP handler 既有过滤/排序口径保持一致（缺省 moduleType 视为 chat，workspaceId 兜底）。
 */
import { PROJECT_ENTITY_ID_RE } from '@openliri/infra/constants';
import type { LiteSessionSummary } from './LiteSessionLister';

export interface LiteSessionQuery {
  moduleType?: string;
  projectId?: string;
  includeArchived?: boolean;
  section?: string;
  limit?: number;
  offset?: number;
}

export interface LiteSessionPage {
  items: LiteSessionSummary[];
  total: number;
  limit: number;
  offset: number;
}

function resolveModuleType(s: LiteSessionSummary): string {
  if (s.moduleType) return s.moduleType;
  if (
    typeof s.workspaceId === 'string' &&
    (/^project-/.test(s.workspaceId) ||
      PROJECT_ENTITY_ID_RE.test(s.workspaceId))
  ) {
    return 'project';
  }
  return 'chat';
}

function resolveProjectId(s: LiteSessionSummary): string | undefined {
  if (s.projectId) return s.projectId;
  const ws = s.workspaceId;
  if (typeof ws !== 'string') return undefined;
  const m = /^project-(.+)$/.exec(ws);
  if (m) return m[1];
  if (PROJECT_ENTITY_ID_RE.test(ws)) return ws;
  return undefined;
}

export function queryLiteSessions(
  sessions: readonly LiteSessionSummary[],
  query: LiteSessionQuery = {}
): LiteSessionPage {
  const moduleType = query.moduleType?.trim() || undefined;
  const projectId = query.projectId?.trim() || undefined;
  const section = query.section?.trim() || '';
  const filtered = sessions.filter((s) => {
    if (moduleType && resolveModuleType(s) !== moduleType) return false;
    if (projectId && resolveProjectId(s) !== projectId) return false;
    if (
      query.includeArchived !== true &&
      typeof s.archivedAt === 'string' &&
      s.archivedAt.length > 0
    ) {
      return false;
    }
    if (
      section &&
      section !== 'all' &&
      (typeof s.section === 'string' ? s.section : undefined) !== section
    ) {
      return false;
    }
    return true;
  });
  const sorted = [...filtered].sort(
    (a, b) =>
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
      a.id.localeCompare(b.id)
  );
  const rawLimit = query.limit ?? 100;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), 500)
      : 100;
  const rawOffset = query.offset ?? 0;
  const offset =
    Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  return {
    items: sorted.slice(offset, offset + limit),
    total: sorted.length,
    limit,
    offset,
  };
}
