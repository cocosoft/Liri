export interface ReadState {
  lastReadSeq: number;
  lastReadAt?: number;
  hasUnread: boolean;
}

export function validateReadSeq(seq: number, lastSeq: number): boolean {
  return (
    Number.isInteger(seq) &&
    Number.isInteger(lastSeq) &&
    seq >= 0 &&
    seq <= lastSeq
  );
}

export function advanceReadState(
  currentReadSeq: number,
  nextReadSeq: number,
  lastSeq: number,
  now: number = Date.now()
): ReadState {
  const base =
    Number.isInteger(currentReadSeq) && currentReadSeq >= 0
      ? Math.min(currentReadSeq, Math.max(0, lastSeq))
      : 0;
  const requested = validateReadSeq(nextReadSeq, lastSeq) ? nextReadSeq : base;
  const lastReadSeq = Math.max(base, requested);
  return {
    lastReadSeq,
    lastReadAt: now,
    hasUnread: lastSeq > lastReadSeq,
  };
}

export interface UnreadSessionLike {
  updatedAt?: unknown;
  lastReadAt?: unknown;
  metadata?: unknown;
}

/** 2026-12-28 Issue #1718：会话 hasUnread 投影（list 与单条 GET 共用，避免元数据 upsert 误清） */
export function computeSessionHasUnread(session: UnreadSessionLike): boolean {
  const meta =
    session.metadata && typeof session.metadata === 'object'
      ? (session.metadata as Record<string, unknown>)
      : undefined;
  const lastReadAt =
    typeof meta?.lastReadAt === 'number'
      ? meta.lastReadAt
      : typeof session.lastReadAt === 'number'
        ? session.lastReadAt
        : undefined;
  const rawUpdatedAt = session.updatedAt;
  const updatedAtMs =
    typeof rawUpdatedAt === 'number'
      ? rawUpdatedAt
      : typeof rawUpdatedAt === 'string'
        ? Date.parse(rawUpdatedAt)
        : NaN;
  return (
    lastReadAt !== undefined &&
    Number.isFinite(updatedAtMs) &&
    updatedAtMs > lastReadAt
  );
}

export interface ArchivableSession {
  archivedAt?: unknown;
}

export function filterArchived<T extends ArchivableSession>(
  sessions: readonly T[],
  includeArchived = false
): T[] {
  if (includeArchived) return [...sessions];
  return sessions.filter(
    (s) => typeof s.archivedAt !== 'string' || s.archivedAt.length === 0
  );
}

export interface SectionedSession {
  section?: unknown;
  metadata?: unknown;
}

/** 2026-12-25：按会话分区过滤（"all"/空不过滤；缺失/空 section 不匹配具体分区） */
export function filterSessionsBySection<T extends SectionedSession>(
  sessions: readonly T[],
  section?: string | null
): T[] {
  const target = typeof section === 'string' ? section.trim() : '';
  if (!target || target === 'all') return [...sessions];
  return sessions.filter((session) => {
    const top =
      typeof session.section === 'string' ? session.section : undefined;
    const metadata =
      session.metadata && typeof session.metadata === 'object'
        ? (session.metadata as Record<string, unknown>)
        : undefined;
    const meta =
      typeof metadata?.section === 'string' ? metadata.section : undefined;
    return (top ?? meta) === target;
  });
}

export interface LineageSession {
  id: string;
  title?: string;
  status?: string;
  updatedAt?: string | number;
  metadata?: Record<string, unknown> | null;
}

export interface LineageNode {
  id: string;
  title?: string;
  /** 2026-12-28 Issue #1586：侧边对话活动投影字段 */
  sideChat?: boolean;
  archivedAt?: string;
  status?: string;
  updatedAt?: string | number;
  used?: boolean;
}

export interface SessionLineage {
  sessionId: string;
  parentSessionId?: string;
  seedLength?: number;
  ancestors: LineageNode[];
  children: LineageNode[];
}

export function buildLineage(
  sessions: readonly LineageSession[],
  sessionId: string
): SessionLineage {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const self = byId.get(sessionId);
  const parentOf = (session: LineageSession): string | undefined => {
    const value = session.metadata?.parentSessionId;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const nodeOf = (s: LineageSession): LineageNode => {
    const sideChat = s.metadata?.sideChat === true;
    const archivedAt =
      typeof s.metadata?.archivedAt === 'string' &&
      s.metadata.archivedAt.length > 0
        ? s.metadata.archivedAt
        : undefined;
    const status =
      typeof s.status === 'string' && s.status.length > 0
        ? s.status
        : undefined;
    const updatedAt =
      typeof s.updatedAt === 'string' || typeof s.updatedAt === 'number'
        ? s.updatedAt
        : undefined;
    return {
      id: s.id,
      ...(typeof s.title === 'string' ? { title: s.title } : {}),
      ...(sideChat ? { sideChat: true } : {}),
      ...(archivedAt ? { archivedAt } : {}),
      ...(status ? { status } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  };
  const ancestors: LineageNode[] = [];
  const seen = new Set<string>([sessionId]);
  let cursor = self;
  while (cursor) {
    const parentId = parentOf(cursor);
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    ancestors.unshift(nodeOf(parent));
    cursor = parent;
  }
  const children = sessions
    .filter((s) => parentOf(s) === sessionId)
    .map(nodeOf);
  const seedLengthRaw = self?.metadata?.seedLength;
  return {
    sessionId,
    ...(self && parentOf(self) ? { parentSessionId: parentOf(self) } : {}),
    ...(typeof seedLengthRaw === 'number' && Number.isInteger(seedLengthRaw)
      ? { seedLength: seedLengthRaw }
      : {}),
    ancestors,
    children,
  };
}
