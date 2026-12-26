/**
 * 团队共享任务板纯逻辑（Phase 2 Task 2-1，2026-12-26）
 *
 * 统一状态派生、DAG 依赖校验、ready 判定、CAS 前置校验与 writeScope 提示；
 * 真正持久化仍由 `SqliteTaskStore.kanban_cards` 单一表承担（不新建平行表）。
 */

/** 任务板状态常量（由 column_id + deleted_at 派生，不另存第二事实源） */
export const TEAM_TASK_STATUS = {
  PENDING: "pending",
  IN_PROGRESS: "in_progress",
  COMPLETED: "completed",
  DELETED: "deleted",
} as const;

export const TEAM_TASK_STATUSES = [
  TEAM_TASK_STATUS.PENDING,
  TEAM_TASK_STATUS.IN_PROGRESS,
  TEAM_TASK_STATUS.COMPLETED,
  TEAM_TASK_STATUS.DELETED,
] as const;
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number];

/** 任务板语义所需的最小卡片形状 */
export interface BoardCardLike {
  id: string;
  columnId: string;
  blockedBy?: string[];
  ownerAgentId?: string;
  ownerName?: string;
  writeScopes?: string[];
  teamId?: string;
  deletedAt?: number;
}

export interface BoardProjection {
  status: TeamTaskStatus;
  ready: boolean;
  writeScopeWarnings: string[];
}

export function isTeamTaskStatus(value: unknown): value is TeamTaskStatus {
  return (
    typeof value === "string" &&
    (TEAM_TASK_STATUSES as readonly string[]).includes(value)
  );
}

/** 状态派生：墓碑优先，其次列（done=completed / in_progress=in_progress / 其余=pending） */
export function deriveTeamTaskStatus(card: BoardCardLike): TeamTaskStatus {
  if (card.deletedAt !== undefined) return TEAM_TASK_STATUS.DELETED;
  if (card.columnId === "done") return TEAM_TASK_STATUS.COMPLETED;
  if (card.columnId === "in_progress") return TEAM_TASK_STATUS.IN_PROGRESS;
  return TEAM_TASK_STATUS.PENDING;
}

/** 依赖是否全部 completed（缺失/墓碑/未完成均视为未满足） */
export function areBlockersCompleted(
  card: BoardCardLike,
  allCards: readonly BoardCardLike[],
): boolean {
  const deps = card.blockedBy ?? [];
  if (deps.length === 0) return true;
  const byId = new Map(allCards.map((item) => [item.id, item]));
  return deps.every((depId) => {
    const blocker = byId.get(depId);
    return (
      blocker !== undefined &&
      blocker.deletedAt === undefined &&
      deriveTeamTaskStatus(blocker) === "completed"
    );
  });
}

function normalizeScope(scope: string): string {
  return scope
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/** 对外归一 writeScope（去除 ./ 前缀与尾斜杠并统一分隔符） */
export function normalizeBoardScope(scope: string): string {
  return normalizeScope(scope);
}

/** writeScopes 仅提示不阻断：非法路径 + 与活动任务重叠 */
export function computeWriteScopeWarnings(
  card: BoardCardLike,
  allCards: readonly BoardCardLike[],
): string[] {
  if (card.deletedAt !== undefined) return [];
  const warnings = new Set<string>();
  const rawScopes = card.writeScopes ?? [];
  const scopes: string[] = [];
  for (const raw of rawScopes) {
    if (typeof raw !== "string" || raw.trim() === "") {
      warnings.add("writeScopes 含空路径");
      continue;
    }
    const normalized = normalizeScope(raw);
    if (
      normalized.startsWith("/") ||
      /^[A-Za-z]:\//.test(normalized) ||
      normalized.split("/").includes("..")
    ) {
      warnings.add(`writeScope 应为工作区相对路径: ${raw}`);
    }
    scopes.push(normalized);
  }
  if (scopes.length === 0) return [...warnings];

  for (const other of allCards) {
    if (
      other.id === card.id ||
      other.deletedAt !== undefined ||
      deriveTeamTaskStatus(other) === "completed"
    ) {
      continue;
    }
    const otherScopes = (other.writeScopes ?? [])
      .map((item) => normalizeScope(item))
      .filter(Boolean);
    for (const a of scopes) {
      for (const b of otherScopes) {
        if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
          warnings.add(`writeScope 与任务 ${other.id} 重叠: ${a}`);
        }
      }
    }
  }
  return [...warnings];
}

/** 卡片派生视图 */
export function projectBoardCard(
  card: BoardCardLike,
  allCards: readonly BoardCardLike[],
): BoardProjection {
  const status = deriveTeamTaskStatus(card);
  const ready = status === "pending" && areBlockersCompleted(card, allCards);
  return {
    status,
    ready,
    writeScopeWarnings: computeWriteScopeWarnings(card, allCards),
  };
}

/**
 * 校验 blockedBy：非空、无重复、不依赖自身、引用存在且未墓碑、无循环依赖。
 * @returns 错误文案；合法返回 null
 */
export function validateBlockedBy(
  cardId: string,
  blockedBy: readonly string[],
  allCards: readonly BoardCardLike[],
): string | null {
  const seen = new Set<string>();
  for (const raw of blockedBy) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return "blockedBy 含空依赖 id";
    }
    const dep = raw.trim();
    if (dep === cardId) return `任务 ${cardId} 不能依赖自身`;
    if (seen.has(dep)) return `blockedBy 含重复依赖: ${dep}`;
    seen.add(dep);
    const target = allCards.find((item) => item.id === dep);
    if (!target || target.deletedAt !== undefined) {
      return `blockedBy 引用了不存在的任务: ${dep}`;
    }
  }

  const adjacency = new Map<string, string[]>();
  for (const card of allCards) {
    if (card.deletedAt !== undefined) continue;
    adjacency.set(card.id, [...(card.blockedBy ?? [])]);
  }
  adjacency.set(cardId, [...blockedBy]);

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const hasCycle = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of adjacency.get(id) ?? []) {
      if (hasCycle(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return hasCycle(cardId) ? `blockedBy 形成循环依赖（涉及 ${cardId}）` : null;
}
