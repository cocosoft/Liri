/**
 * ProjectsHome — 「项目」模块首页（/projects）。
 *
 * 2026-12-05（用户裁定）：单击侧栏「项目」直达模块首页，**平铺全部项目**；
 * 进入单个项目后不再显示其它项目列表。
 *
 * 数据源与详情页同源（`useUserProjects`），本组件只做展示与本地搜索。
 */
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { DashboardIcon, SearchIcon } from "@/assets/icons";
import { useRootStore } from "@/stores/root-store";
import {
  selectProjectSessionsByLedger,
  type ProjectSessionLedger,
} from "@/utils/projectSessionLedger";
import { useSessionControlStore } from "@/stores/sessionControlStore";
import { isRequiresAction } from "@/utils/sessionStatus";
import type { Workspace } from "@/stores/root-store/types";
import {
  WORKSPACE_STATUS_ACTIVE,
  WORKSPACE_STATUS_ARCHIVED,
  WORKSPACE_STATUS_COMPLETED,
} from "@/stores/root-store/types";
import { buildProjectSearchHits } from "@/utils/projectSearch";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";
import { groupProjects } from "@/utils/projectGrouping";
import { formatRelativeTime } from "@/utils/format";

/** 高亮查询词的第一个字面命中片段（拼音命中无字面片段时原样显示） */
function renderHighlight(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const index = text.toLowerCase().indexOf(q.toLowerCase());
  if (index < 0) return text;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded bg-yellow-200 px-0.5 dark:bg-yellow-700/50">
        {text.slice(index, index + q.length)}
      </mark>
      {text.slice(index + q.length)}
    </>
  );
}

interface Props {
  projects: Workspace[];
  onOpen: (projectId: string) => void;
  onCreate: () => void;
  /** 后端项目目录首次加载中（显示占位，避免先展示本地残留再跳变） */
  loading?: boolean;
  /** Phase 4.1：归档/恢复项目（持久化由调用方处理） */
  onArchive?: (projectId: string) => void;
  onRestore?: (projectId: string) => void;
  /** Phase 4.1：手动排序（按新的显示顺序提交项目 id 列表） */
  onReorder?: (orderedIds: string[]) => void;
  /** 工作区有序会话账本（后端口径，优先于 metadata 过滤） */
  sessionLedger?: ProjectSessionLedger;
  /** 多工作区会话视图中点击某条会话（缺省回退打开项目） */
  onOpenSession?: (projectId: string, sessionId: string) => void;
}

export function ProjectsHome({
  projects,
  onOpen,
  onCreate,
  loading = false,
  onArchive,
  onRestore,
  onReorder,
  sessionLedger,
  onOpenSession,
}: Props) {
  const { t } = useTranslation();
  const chatSessions = useRootStore((s) => s.chatSessions);
  const sessionControl = useSessionControlStore((s) => s.sessions);
  const [viewMode, setViewMode] = useState<"projects" | "workspaces">(
    "projects",
  );
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [sortMode, setSortMode] = useState<"recent" | "name" | "manual">(
    "recent",
  );
  const [statusFilter, setStatusFilter] = useState<
    "all" | NonNullable<Workspace["status"]>
  >("all");

  // P1-2：按名称 / 拼音 / 会话标题统一命中索引（含命中来源，用于展示「会话：<命中标题>」）
  const searchHits = useMemo(() => {
    const q = query.trim();
    if (!q) return null;
    return buildProjectSearchHits(
      projects.map((p) => ({
        id: p.id,
        name: sanitizeProjectDisplayName(p.name) || t("projects.untitled"),
      })),
      chatSessions.map((s) => ({
        id: s.id,
        title: s.title,
        projectId:
          (s as { projectId?: string | null }).projectId ??
          (s as { workspaceId?: string | null }).workspaceId,
      })),
      q,
    );
  }, [projects, chatSessions, query, t]);

  const filtered = useMemo(() => {
    const matchesStatus = (project: Workspace) => {
      if (statusFilter === "all") return true;
      if (statusFilter === WORKSPACE_STATUS_ACTIVE) {
        return (
          project.status !== WORKSPACE_STATUS_COMPLETED &&
          project.status !== WORKSPACE_STATUS_ARCHIVED
        );
      }
      return project.status === statusFilter;
    };
    return projects.filter(
      (project) =>
        matchesStatus(project) &&
        (!searchHits || searchHits.has(project.id)),
    );
  }, [projects, searchHits, statusFilter]);

  // P1-3：置顶优先 + 最近活跃/名称排序（同分用 id 兜底，保证顺序稳定）
  const displayed = useMemo(() => {
    const displayName = (p: Workspace) =>
      sanitizeProjectDisplayName(p.name) || t("projects.untitled");
    return [...filtered].sort((a, b) => {
      if ((a.pinned === true) !== (b.pinned === true)) {
        return a.pinned === true ? -1 : 1;
      }
      if (sortMode === "name") {
        return (
          displayName(a).localeCompare(displayName(b)) ||
          a.id.localeCompare(b.id)
        );
      }
      if (sortMode === "manual") {
        const aOrder = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
        const bOrder = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
        if (aOrder !== bOrder) return aOrder - bOrder;
        return (
          displayName(a).localeCompare(displayName(b)) ||
          a.id.localeCompare(b.id)
        );
      }
      return (
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
        displayName(a).localeCompare(displayName(b)) ||
        a.id.localeCompare(b.id)
      );
    });
  }, [filtered, sortMode, t]);

  const sessionsForProject = useCallback(
    (projectId: string) =>
      selectProjectSessionsByLedger(projectId, sessionLedger, chatSessions),
    [sessionLedger, chatSessions],
  );
  const sessionCount = (projectId: string) =>
    sessionsForProject(projectId).length;

  // P2-5：休眠/归档仅作提示，不参与启动门禁（沿用与旧列表同一分组纯函数）。
  const dormantIds = useMemo(() => {
    const groups = groupProjects(projects, {
      now: Date.now(),
      sessionsOfProject: (projectId) => sessionsForProject(projectId),
      sessionTs: (session) =>
        session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0,
    });
    return {
      dormant: new Set(groups.dormantProjects.map((p) => p.id)),
      archived: new Set(groups.archivedProjects.map((p) => p.id)),
    };
  }, [projects, sessionsForProject]);

  const moveProject = (index: number, delta: number) => {
    const ids = displayed.map((p) => p.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    const tmp = ids[index]!;
    ids[index] = ids[target]!;
    ids[target] = tmp;
    onReorder?.(ids);
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      <div className="mx-auto w-full max-w-6xl px-6 py-8">
        <div className="mb-5 flex items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900 dark:text-gray-100">
              {t("projects.title")}
            </h1>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              {loading
                ? t("common.loading")
                : t("projects.totalProjects", { count: projects.length })}
            </p>
          </div>
          <button
            type="button"
            onClick={onCreate}
            className="shrink-0 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-blue-700"
          >
            + {t("projects.newProject")}
          </button>
        </div>

        {!loading && projects.length > 0 && (
          <div className="mb-3 flex items-center gap-1 text-xs" role="tablist" aria-label={t("projects.viewModeAria")}>
            {(
              [
                ["projects", "projects.viewProjects"],
                ["workspaces", "projects.viewWorkspaces"],
              ] as const
            ).map(([mode, labelKey]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={viewMode === mode}
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
                className={`rounded px-2 py-1 transition-colors ${
                  viewMode === mode
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        )}

        {!loading && projects.length > 0 && (
          <div className="mb-3 flex items-center gap-1 text-xs">
            {(
              [
                ["all", "projects.filterAll"],
                [WORKSPACE_STATUS_ACTIVE, "projects.filterActive"],
                [WORKSPACE_STATUS_COMPLETED, "projects.filterCompleted"],
                [WORKSPACE_STATUS_ARCHIVED, "projects.filterArchived"],
              ] as const
            ).map(([id, labelKey]) => (
              <button
                key={id}
                type="button"
                aria-pressed={statusFilter === id}
                onClick={() => setStatusFilter(id)}
                className={`rounded px-2 py-1 transition-colors ${
                  statusFilter === id
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        )}

        {!loading && projects.length > 0 && (
          <div className="mb-4 flex max-w-xl items-center gap-3">
            <div className="relative max-w-sm flex-1">
              {/* 放大镜可点击聚焦搜索框（纯指针便利；键盘用户直接 Tab 到 input） */}
              <span
                aria-hidden="true"
                onClick={() => searchInputRef.current?.focus()}
                className="absolute left-2.5 top-1/2 flex -translate-y-1/2 cursor-text text-gray-400"
              >
                <SearchIcon size={14} />
              </span>
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) setQuery("");
                }}
                placeholder={t("projects.searchPlaceholder")}
                aria-label={t("projects.searchPlaceholder")}
                className="w-full rounded-md border border-gray-200 bg-white py-1.5 pl-8 pr-8 text-sm text-gray-700 placeholder-gray-400 outline-none focus:border-blue-400 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
              />
              {query.trim() && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={t("projects.clearSearch")}
                  title={t("projects.clearSearch")}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 text-xs text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                >
                  ×
                </button>
              )}
            </div>
            {query.trim() && (
              <span
                className="shrink-0 text-xs text-gray-500 dark:text-gray-400"
                aria-live="polite"
              >
                {t("projects.searchCount", {
                  count: displayed.length,
                  total: projects.length,
                })}
              </span>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1 text-xs">
              <button
                type="button"
                onClick={() => setSortMode("recent")}
                aria-pressed={sortMode === "recent"}
                title={t("projects.sortByRecent")}
                className={`rounded px-2 py-1 transition-colors ${
                  sortMode === "recent"
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {t("projects.sortRecentShort")}
              </button>
              <button
                type="button"
                onClick={() => setSortMode("name")}
                aria-pressed={sortMode === "name"}
                title={t("projects.sortByName")}
                className={`rounded px-2 py-1 transition-colors ${
                  sortMode === "name"
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {t("projects.sortNameShort")}
              </button>
              <button
                type="button"
                onClick={() => setSortMode("manual")}
                aria-pressed={sortMode === "manual"}
                title={t("projects.sortByManual")}
                className={`rounded px-2 py-1 transition-colors ${
                  sortMode === "manual"
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
                }`}
              >
                {t("projects.sortManualShort")}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4"
            aria-busy="true"
            aria-label={t("common.loading")}
          >
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="h-[112px] animate-pulse rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800"
              />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-gray-200 py-16 text-center dark:border-gray-700">
            <DashboardIcon
              size={44}
              className="mb-3 text-gray-300 dark:text-gray-700"
            />
            <p className="text-base font-medium text-gray-600 dark:text-gray-300">
              {projects.length === 0
                ? t("projects.noProjects")
                : query.trim()
                  ? t("projects.noMatchQuery", { query })
                  : t("projects.noMatchFilter")}
            </p>
            {projects.length === 0 ? (
              <button
                type="button"
                onClick={onCreate}
                className="mt-3 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-blue-700"
              >
                {t("projects.createFirst")}
              </button>
            ) : (
              <p className="mt-1 text-sm text-gray-400 dark:text-gray-500">
                {t("projects.noMatchHint")}
              </p>
            )}
          </div>
        ) : viewMode === "workspaces" ? (
          <div className="space-y-4" data-testid="projects-workspaces-view">
            {displayed.map((project) => {
              const name =
                sanitizeProjectDisplayName(project.name) ||
                t("projects.untitled");
              const sessions = sessionsForProject(project.id);
              return (
                <section
                  key={project.id}
                  className="rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800"
                >
                  <header className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2 dark:border-gray-700">
                    <button
                      type="button"
                      onClick={() => onOpen(project.id)}
                      className="truncate text-sm font-medium text-gray-800 hover:text-blue-600 dark:text-gray-100 dark:hover:text-blue-400"
                    >
                      {renderHighlight(name, query)}
                    </button>
                    <span className="shrink-0 text-[11px] text-gray-400 dark:text-gray-500">
                      {t("projects.sessionCount", { count: sessions.length })}
                    </span>
                  </header>
                  {sessions.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-gray-400 dark:text-gray-500">
                      {t("projects.noSessionsInWorkspace")}
                    </p>
                  ) : (
                    <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                      {sessions.map((session) => {
                        const sid = session.id;
                        const title =
                          (session as { title?: string }).title ||
                          sid.slice(0, 8);
                        const control = sessionControl[sid];
                        const running = control?.streaming === true;
                        const pendingApproval =
                          control?.pendingApproval === true ||
                          isRequiresAction(
                            (session as { status?: string }).status,
                          );
                        const unread =
                          (session as { hasUnread?: boolean }).hasUnread ===
                          true;
                        const rawUpdated = (
                          session as { updatedAt?: string | number }
                        ).updatedAt;
                        const updatedIso =
                          typeof rawUpdated === "number"
                            ? new Date(rawUpdated).toISOString()
                            : typeof rawUpdated === "string"
                              ? rawUpdated
                              : "";
                        return (
                          <li key={sid}>
                            <button
                              type="button"
                              data-session-id={sid}
                              onClick={() =>
                                onOpenSession
                                  ? onOpenSession(project.id, sid)
                                  : onOpen(project.id)
                              }
                              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 transition-colors hover:bg-blue-50/50 dark:text-gray-200 dark:hover:bg-gray-700"
                            >
                              {running && (
                                <span
                                  role="status"
                                  title={t("chat.streamingLabel")}
                                  aria-label={t("chat.streamingLabel")}
                                  className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-green-500"
                                />
                              )}
                              {pendingApproval && (
                                <span
                                  title={t("chat.sessionStatusRequiresActionShort")}
                                  className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600 dark:bg-amber-900/30 dark:text-amber-300"
                                >
                                  {t("chat.sessionStatusRequiresActionShort")}
                                </span>
                              )}
                              {unread && (
                                <span
                                  title={t("chat.unreadSession")}
                                  aria-label={t("chat.unreadSession")}
                                  className="inline-block h-2 w-2 shrink-0 rounded-full bg-blue-500"
                                />
                              )}
                              <span className="min-w-0 flex-1 truncate">
                                {title}
                              </span>
                              {updatedIso && (
                                <span className="shrink-0 text-[11px] text-gray-400 dark:text-gray-500">
                                  {formatRelativeTime(updatedIso)}
                                </span>
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {displayed.map((project, displayIndex) => {
              const name =
                sanitizeProjectDisplayName(project.name) ||
                t("projects.untitled");
              const count = sessionCount(project.id);
              const sessionHit = searchHits?.get(project.id)?.sessionTitle;
              const updatedMs =
                typeof project.updatedAt === "number" && project.updatedAt > 0
                  ? project.updatedAt
                  : null;
              // 2026-12-21：描述与标题相同/仅由标题重复组成（自动建项目常见）时不再重复展示
              const desc = project.description?.trim();
              const normName = name.trim().toLowerCase();
              const descRest = desc
                ? desc
                    .toLowerCase()
                    .split(normName)
                    .join("")
                    .replace(/[\s\p{P}]+/gu, "")
                : "";
              const showDesc = !!desc && descRest.length > 0;
              return (
                <div
                  key={project.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpen(project.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(project.id);
                    }
                  }}
                  className="group flex min-h-[112px] flex-col rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-blue-300 hover:bg-blue-50/40 dark:border-gray-700 dark:bg-gray-800 dark:hover:border-blue-600 dark:hover:bg-gray-700"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span
                      title={name}
                      className="line-clamp-2 break-words text-sm font-medium text-gray-800 group-hover:text-blue-700 dark:text-gray-100 dark:group-hover:text-blue-400"
                    >
                      {renderHighlight(name, query)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {sortMode === "manual" && onReorder && (
                        <>
                          <button
                            type="button"
                            aria-label={t("projects.moveUp")}
                            title={t("projects.moveUp")}
                            disabled={displayIndex === 0}
                            onClick={(e) => {
                              e.stopPropagation();
                              moveProject(displayIndex, -1);
                            }}
                            className="rounded px-1 text-[11px] text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:opacity-30 dark:hover:bg-gray-700"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            aria-label={t("projects.moveDown")}
                            title={t("projects.moveDown")}
                            disabled={displayIndex === displayed.length - 1}
                            onClick={(e) => {
                              e.stopPropagation();
                              moveProject(displayIndex, 1);
                            }}
                            className="rounded px-1 text-[11px] text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:opacity-30 dark:hover:bg-gray-700"
                          >
                            ↓
                          </button>
                        </>
                      )}
                      {project.status === WORKSPACE_STATUS_ARCHIVED ? (
                        <button
                          type="button"
                          aria-label={t("projects.restoreProject")}
                          title={t("projects.restoreProject")}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRestore?.(project.id);
                          }}
                          className="rounded px-1 text-[11px] text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        >
                          ↩
                        </button>
                      ) : project.status !== WORKSPACE_STATUS_COMPLETED ? (
                        <button
                          type="button"
                          aria-label={t("projects.archiveProject")}
                          title={t("projects.archiveProject")}
                          onClick={(e) => {
                            e.stopPropagation();
                            onArchive?.(project.id);
                          }}
                          className="rounded px-1 text-[11px] text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
                        >
                          📦
                        </button>
                      ) : null}
                      {project.status === WORKSPACE_STATUS_COMPLETED ? (
                        <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                          {t("projects.completedBadge")}
                        </span>
                      ) : project.status === WORKSPACE_STATUS_ARCHIVED ? (
                        <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                          {t("projects.archived")}
                        </span>
                      ) : dormantIds.dormant.has(project.id) ? (
                        <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
                          {t("projects.dormantBadge")}
                        </span>
                      ) : dormantIds.archived.has(project.id) ? (
                        <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                          {t("projects.archived")}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {sessionHit && (
                    <p className="mt-1 line-clamp-1 text-[11px] text-amber-600 dark:text-amber-400">
                      {t("projects.matchedSessionPrefix")}
                      {renderHighlight(sessionHit, query)}
                    </p>
                  )}
                  {showDesc && (
                    <p className="mt-1 line-clamp-2 text-xs text-gray-500 dark:text-gray-400">
                      {desc}
                    </p>
                  )}
                  <div className="mt-auto flex items-center gap-2 pt-3 text-[11px] text-gray-400 dark:text-gray-500">
                    <span>{t("projects.sessionCount", { count })}</span>
                    {updatedMs !== null && (
                      <span>
                        {t("projects.lastActive", {
                          time: formatRelativeTime(
                            new Date(updatedMs).toISOString(),
                          ),
                        })}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
