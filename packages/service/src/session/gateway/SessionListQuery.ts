/**
 * Phase P2：完整会话列表查询（作用域/归档/分区/排序/分页）数据源层收口。
 * 与 HTTP handler 既有筛选/排序口径一致，供 `listSessionsPage` 复用。
 */
import { PROJECT_ENTITY_ID_RE } from '@openliri/infra/constants';
export interface QueryableSession {
  id: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  metadata?: unknown;
}


export interface SessionListQuery {
  moduleType?: string;
  projectId?: string;
  includeArchived?: boolean;
  section?: string;
  limit?: number;
  offset?: number;
}

export interface SessionListPage<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

function metaOf(session: QueryableSession): Record<string, unknown> {
  return (session.metadata ?? {}) as Record<string, unknown>;
}

function resolveModuleType(md: Record<string, unknown>): string {
  if (typeof md.moduleType === 'string' && md.moduleType) return md.moduleType;
  const ws = md.workspaceId;
  if (
    typeof ws === 'string' &&
    (/^project-/.test(ws) || PROJECT_ENTITY_ID_RE.test(ws))
  ) {
    return 'project';
  }
  return 'chat';
}

function resolveProjectId(md: Record<string, unknown>): string | undefined {
  if (typeof md.projectId === 'string' && md.projectId) return md.projectId;
  const ws = md.workspaceId;
  if (typeof ws !== 'string') return undefined;
  const m = /^project-(.+)$/.exec(ws);
  if (m) return m[1];
  if (PROJECT_ENTITY_ID_RE.test(ws)) return ws;
  return undefined;
}

function timestampOf(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function querySessions<T extends QueryableSession>(
  sessions: readonly T[],
  query: SessionListQuery = {}
): SessionListPage<T> {
  const moduleType = query.moduleType?.trim() || undefined;
  const projectId = query.projectId?.trim() || undefined;
  const section = query.section?.trim() || '';
  const filtered = sessions.filter((session) => {
    const md = metaOf(session);
    if (moduleType && resolveModuleType(md) !== moduleType) return false;
    if (projectId && resolveProjectId(md) !== projectId) return false;
    if (query.includeArchived !== true) {
      const archived =
        typeof (session as unknown as Record<string, unknown>).archivedAt ===
        'string'
          ? (session as unknown as Record<string, unknown>).archivedAt
          : md.archivedAt;
      if (typeof archived === 'string' && archived.length > 0) return false;
    }
    if (section && section !== 'all') {
      const top =
        typeof (session as unknown as Record<string, unknown>).section ===
        'string'
          ? (session as unknown as Record<string, unknown>).section
          : undefined;
      const meta = typeof md.section === 'string' ? md.section : undefined;
      if ((top ?? meta) !== section) return false;
    }
    return true;
  });
  const sorted = [...filtered].sort((a, b) => {
    const delta =
      timestampOf(b.updatedAt ?? b.createdAt) -
      timestampOf(a.updatedAt ?? a.createdAt);
    if (delta !== 0) return delta;
    return a.id.localeCompare(b.id);
  });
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
