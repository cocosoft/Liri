/** 2026-12-25（对标 DSH tool-session-list / tool-session-control）纯 helper */

export interface AgentSessionLike {
  id: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  status?: string;
  metadata?: object | null;
}

function metadataRecord(session: AgentSessionLike): Record<string, unknown> {
  const metadata = session.metadata;
  return metadata && typeof metadata === 'object'
    ? (metadata as Record<string, unknown>)
    : {};
}

export interface FilterAgentSessionsOptions {
  includeArchived?: boolean;
  workspaceId?: string;
  limit?: number;
  offset?: number;
}

export interface FilterAgentSessionsResult<T> {
  items: T[];
  total: number;
  truncated: boolean;
}

export const AGENT_SESSION_DEFAULT_LIMIT = 20;
export const AGENT_SESSION_MAX_LIMIT = 100;

export function isArchivedAgentSession(session: AgentSessionLike): boolean {
  const metadata = metadataRecord(session);
  const top = (session as { archivedAt?: unknown }).archivedAt;
  const archived =
    typeof top === 'string'
      ? top
      : typeof metadata.archivedAt === 'string'
        ? metadata.archivedAt
        : undefined;
  return typeof archived === 'string' && archived.length > 0;
}

function normalizeNonNegativeInt(
  value: number | undefined,
  fallback: number
): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export function filterAgentSessions<T extends AgentSessionLike>(
  sessions: readonly T[],
  options: FilterAgentSessionsOptions = {}
): FilterAgentSessionsResult<T> {
  const workspaceId = options.workspaceId?.trim();
  const matched: T[] = [];
  for (const session of sessions) {
    if (!options.includeArchived && isArchivedAgentSession(session)) continue;
    if (workspaceId) {
      const metadata = metadataRecord(session);
      const wsId = metadata.workspaceId;
      const wsPath = metadata.workspacePath;
      if (wsId !== workspaceId && wsPath !== workspaceId) continue;
    }
    matched.push(session);
  }
  const limitRaw = normalizeNonNegativeInt(
    options.limit,
    AGENT_SESSION_DEFAULT_LIMIT
  );
  const limit = Math.min(
    AGENT_SESSION_MAX_LIMIT,
    Math.max(1, limitRaw === 0 ? AGENT_SESSION_DEFAULT_LIMIT : limitRaw)
  );
  const offset = normalizeNonNegativeInt(options.offset, 0);
  const items = matched.slice(offset, offset + limit);
  return {
    items,
    total: matched.length,
    truncated: offset + items.length < matched.length,
  };
}

export type SessionSendTargetValidation =
  | { ok: true }
  | { ok: false; reason: 'archived' };

export function validateSessionSendTarget(
  session: AgentSessionLike
): SessionSendTargetValidation {
  if (isArchivedAgentSession(session)) {
    return { ok: false, reason: 'archived' };
  }
  return { ok: true };
}
