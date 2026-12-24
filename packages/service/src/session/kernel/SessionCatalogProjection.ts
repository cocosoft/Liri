/**
 * 阶段 P2（2026-12-22）：事件派生的内核会话目录投影。
 *
 * 列表/摘要不再依赖旧 metadata 缓存：枚举内核端口中的会话，逐会话只读回放事件并按
 * `projectSessionSummary` 派生标题/工作目录/状态/计数；按最近活动时间倒序排列。
 */
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";
import {
  SessionNotFoundError,
  type SessionFormatGeneration,
} from "../contracts/sessionPersistenceContract";
import type { LiriEvent } from "../types/events";
import { getLogger } from "@openliri/infra/monitoring";
import {
  projectSessionSummary,
  type SessionSummaryProjection,
} from "./SessionQueryProjection";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import type { SessionProjectionOverlay } from "./SessionMessageProjectionOverlay";
import {
  SessionStatus,
  SessionType,
  type UnifiedSession,
} from "../types/UnifiedSession";

const logger = getLogger("session:kernel:catalog");

export interface KernelCatalogEntry {
  sessionId: string;
  generation: SessionFormatGeneration;
  lastSeq: number;
  createdAt: number;
  lastActivityAt: number;
  messageCount: number;
  roundCount: number;
  sessionStatus: SessionSummaryProjection["sessionStatus"];
  openTurnId: number | null;
  suspendedTurnId: number | null;
  title?: string;
  workspacePath?: string;
}

const SESSION_STATUS_BY_VALUE = new Map<string, SessionStatus>(
  Object.values(SessionStatus).map((status) => [String(status), status]),
);

export function catalogEntryToUnifiedSession(
  entry: KernelCatalogEntry,
): UnifiedSession {
  const status =
    SESSION_STATUS_BY_VALUE.get(entry.sessionStatus) ?? SessionStatus.ACTIVE;
  return {
    id: entry.sessionId,
    type: SessionType.CHAT,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    createdAt: entry.createdAt,
    updatedAt: entry.lastActivityAt,
    lastActivityAt: entry.lastActivityAt,
    status,
    metadata: {
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.workspacePath !== undefined
        ? { workspacePath: entry.workspacePath }
        : {}),
      messageCount: entry.messageCount,
      roundCount: entry.roundCount,
      totalMessages: entry.messageCount,
    },
  };
}

export interface KernelCatalogReport {
  total: number;
  entries: KernelCatalogEntry[];
}

export interface ProjectKernelCatalogOptions {
  /** 可选过滤：sessionId 前缀/标题/工作目录关键词（大小写不敏感） */
  keyword?: string;
  /** 默认 false：不返回 0 条事件的空会话 */
  includeEmpty?: boolean;
  /** 可选：按会话读取旧 metadata 读时投影覆盖（删除墓碑/消息编辑） */
  overlayForSession?: (
    sessionId: string,
  ) => Promise<SessionProjectionOverlay | null>;
  /** 可选：仅纳入满足条件的会话（false = 已回退/非内核事实源，不进入内核目录） */
  sessionFilter?: (sessionId: string) => Promise<boolean>;
}

async function readAllEvents(
  port: SessionPersistencePort,
  sessionId: string,
): Promise<LiriEvent[]> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) events.push(event);
  } finally {
    await reader.close();
  }
  return events;
}

export async function projectKernelSessionCatalog(
  port: SessionPersistencePort,
  options: ProjectKernelCatalogOptions = {},
): Promise<KernelCatalogReport> {
  const listed = await port.list();
  const entries: KernelCatalogEntry[] = [];
  const keyword = options.keyword?.trim().toLowerCase() ?? "";

  for (const item of listed) {
    if (
      options.sessionFilter &&
      !(await options.sessionFilter(item.sessionId))
    ) {
      continue;
    }
    let events: LiriEvent[];
    try {
      events = await readAllEvents(port, item.sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        // 列举与读取之间会话被删除：跳过即可（下次列表自然消失）
        logger.warn("catalog: 会话在列举后消失，跳过", {
          sessionId: item.sessionId,
        });
        continue;
      }
      throw err;
    }
    if (!options.includeEmpty && events.length === 0) continue;
    const overlay = (await options.overlayForSession?.(item.sessionId)) ?? null;
    const summary = projectSessionSummary(events, overlay);
    const entry: KernelCatalogEntry = {
      sessionId: item.sessionId,
      generation: item.generation,
      lastSeq: summary.lastSeq,
      createdAt: events[0]?.time ?? summary.lastActivityAt,
      lastActivityAt: summary.lastActivityAt,
      messageCount: summary.messageCount,
      roundCount: summary.roundCount,
      sessionStatus: summary.sessionStatus,
      openTurnId: summary.openTurnId,
      suspendedTurnId: summary.suspendedTurnId,
      ...(summary.title !== undefined ? { title: summary.title } : {}),
      ...(summary.workspacePath != null
        ? { workspacePath: summary.workspacePath }
        : {}),
    };
    if (keyword) {
      const haystack = [
        entry.sessionId,
        entry.title ?? "",
        entry.workspacePath ?? "",
      ]
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(keyword)) continue;
    }
    entries.push(entry);
  }

  entries.sort(
    (a, b) =>
      b.lastActivityAt - a.lastActivityAt ||
      a.sessionId.localeCompare(b.sessionId),
  );
  return { total: entries.length, entries };
}

/** 内核会话目录 → UnifiedSession 列表（供 SessionGateway.listSessions 钩子合并） */
export async function projectKernelSessionList(
  port: SessionPersistencePort,
  options: ProjectKernelCatalogOptions = {},
): Promise<UnifiedSession[]> {
  const report = await projectKernelSessionCatalog(port, options);
  return report.entries.map(catalogEntryToUnifiedSession);
}

/**
 * 单会话目录投影：直接按 sessionId 只读回放该会话，不调用 `port.list()` 全量枚举，
 * 避免每次按 ID 读取都遍历/回放全部内核会话。
 */
export async function projectKernelSessionById(
  port: SessionPersistencePort,
  sessionId: string,
  options: Pick<ProjectKernelCatalogOptions, "overlayForSession"> = {},
): Promise<UnifiedSession | null> {
  let events: LiriEvent[];
  try {
    events = await readAllEvents(port, sessionId);
  } catch (err) {
    if (err instanceof SessionNotFoundError) return null;
    throw err;
  }
  if (events.length === 0) return null;
  const overlay = (await options.overlayForSession?.(sessionId)) ?? null;
  const summary = projectSessionSummary(events, overlay);
  let generation: SessionFormatGeneration = 1;
  if (typeof port.stat === "function") {
    try {
      generation = (await port.stat(sessionId)).generation;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }
  return catalogEntryToUnifiedSession({
    sessionId,
    generation,
    lastSeq: summary.lastSeq,
    createdAt: events[0]?.time ?? summary.lastActivityAt,
    lastActivityAt: summary.lastActivityAt,
    messageCount: summary.messageCount,
    roundCount: summary.roundCount,
    sessionStatus: summary.sessionStatus,
    openTurnId: summary.openTurnId,
    suspendedTurnId: summary.suspendedTurnId,
    ...(summary.title !== undefined ? { title: summary.title } : {}),
    ...(summary.workspacePath != null
      ? { workspacePath: summary.workspacePath }
      : {}),
  });
}

/**
 * 内核会话搜索：匹配会话 ID/标题/工作目录或派生消息正文（大小写不敏感子串）。
 * 纯只读，按最近活动倒序返回 UnifiedSession 列表。
 */
export async function searchKernelSessionList(
  port: SessionPersistencePort,
  query: string,
  options: Pick<
    ProjectKernelCatalogOptions,
    "overlayForSession" | "sessionFilter"
  > = {},
): Promise<UnifiedSession[]> {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return [];
  const listed = await port.list();
  const sessions: UnifiedSession[] = [];
  for (const item of listed) {
    if (
      options.sessionFilter &&
      !(await options.sessionFilter(item.sessionId))
    ) {
      continue;
    }
    let events: LiriEvent[];
    try {
      const reader = await port.openReadOnly(item.sessionId);
      events = [];
      try {
        for await (const event of reader.readAll()) events.push(event);
      } finally {
        await reader.close();
      }
    } catch (err) {
      if (err instanceof SessionNotFoundError) continue;
      throw err;
    }
    if (events.length === 0) continue;
    const overlay = (await options.overlayForSession?.(item.sessionId)) ?? null;
    const summary = projectSessionSummary(events, overlay);
    const haystack = [
      item.sessionId,
      summary.title ?? "",
      summary.workspacePath ?? "",
    ]
      .join("\n")
      .toLowerCase();
    let matched = haystack.includes(keyword);
    if (!matched) {
      const messages = deriveSessionSurface(events, overlay).messages;
      matched = messages.some((message) =>
        (message.content ?? "").toLowerCase().includes(keyword),
      );
    }
    if (!matched) continue;
    sessions.push(
      catalogEntryToUnifiedSession({
        sessionId: item.sessionId,
        generation: item.generation,
        lastSeq: summary.lastSeq,
        createdAt: events[0]?.time ?? summary.lastActivityAt,
        lastActivityAt: summary.lastActivityAt,
        messageCount: summary.messageCount,
        roundCount: summary.roundCount,
        sessionStatus: summary.sessionStatus,
        openTurnId: summary.openTurnId,
        suspendedTurnId: summary.suspendedTurnId,
        ...(summary.title !== undefined ? { title: summary.title } : {}),
        ...(summary.workspacePath != null
          ? { workspacePath: summary.workspacePath }
          : {}),
      }),
    );
  }
  sessions.sort(
    (a, b) =>
      (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
      a.id.localeCompare(b.id),
  );
  return sessions;
}
