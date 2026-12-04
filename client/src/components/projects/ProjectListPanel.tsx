/**
 * 项目列表左栏（搜索 / 排序 / 分组 / 条目操作）。
 *
 * P2-1：从 ProjectsPage 抽出；项目数据由 `useUserProjects` 提供，本组件只负责展示与本地交互。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DashboardIcon,
} from "@/assets/icons";
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";
import type { Workspace } from "@/stores/root-store/types";
import type { ProjectListItem } from "@/services/projectService";
import { deleteProject } from "@/services/projectArtifactService";
import {
  buildProjectSearchHits,
  isPinyinQuery,
  toPinyinInitials,
} from "@/utils/projectSearch";
import { ProjectActionsMenu } from "@/components/projects/ProjectActionsMenu";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";

interface Props {
  /** 全部用户项目（未搜索过滤，用于总数与搜索匹配） */
  allProjects: Workspace[];
  backendProjects: ProjectListItem[];
  selectedProjectId: string | null;
  /** 重命名编辑态（页面持有，头部菜单与列表共用） */
  editingId: string | null;
  editName: string;
  setEditingId: (id: string | null) => void;
  setEditName: (name: string) => void;
  /** 左栏是否收起为窄条 */
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelectProject: (id: string) => void;
  onCreateProject: () => void;
  onRequestRelocate: (
    project: Workspace,
    backendProject?: ProjectListItem,
  ) => void;
  onToggleAutonomy: (projectId: string, enabled: boolean) => void;
  onRequestDelete: (project: Workspace) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
}

export function ProjectListPanel({
  allProjects,
  backendProjects,
  selectedProjectId,
  editingId,
  editName,
  setEditingId,
  setEditName,
  collapsed,
  onToggleCollapsed,
  onSelectProject,
  onCreateProject,
  onRequestRelocate,
  onToggleAutonomy,
  onRequestDelete,
  searchInputRef,
}: Props) {
  const { t } = useTranslation();
  const chatSessions = useRootStore((s) => s.chatSessions);
  const updateWorkspace = useRootStore((s) => s.updateWorkspace);
  const deleteWorkspace = useRootStore((s) => s.deleteWorkspace);
  const completeWorkspace = useRootStore((s) => s.completeWorkspace);
  const uncompleteWorkspace = useRootStore((s) => s.uncompleteWorkspace);
  const togglePinWorkspace = useRootStore((s) => s.togglePinWorkspace);

  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<"recent" | "name">("recent");
  const [contextMenuId, setContextMenuId] = useState<string | null>(null);
  const [dormantExpanded, setDormantExpanded] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const menuTriggerRef = useRef<HTMLElement | null>(null);

  const sessionsOfProject = useCallback(
    (projectId: string) =>
      chatSessions.filter((s) => sessionBelongsToProject(s, projectId)),
    [chatSessions],
  );
  const sessionTs = useCallback(
    (s: { updatedAt?: string }): number =>
      s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
    [],
  );

  const projectSearchHits = useMemo(
    () => buildProjectSearchHits(allProjects, chatSessions, searchQuery),
    [allProjects, chatSessions, searchQuery],
  );

  const projects = useMemo(() => {
    let list = allProjects;
    if (searchQuery.trim()) {
      list = list.filter((w) => projectSearchHits.has(w.id));
    }
    if (sortMode === "name") {
      return [...list].sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
    }
    return list;
  }, [allProjects, projectSearchHits, searchQuery, sortMode]);

  const {
    pinnedProjects,
    todayProjects,
    weekProjects,
    earlierProjects,
    dormantProjects,
    archivedProjects,
  } = useMemo(() => {
    const now = Date.now();
    const pinned: typeof projects = [];
    const today: typeof projects = [];
    const week: typeof projects = [];
    const earlier: typeof projects = [];
    const dormant: typeof projects = [];
    const archived: typeof projects = [];

    for (const p of projects) {
      if (p.pinned) {
        pinned.push(p);
        continue;
      }
      const projSessions = sessionsOfProject(p.id);
      // 无会话项目用创建时间归组，避免全部堆进「今天」
      const latest =
        projSessions.length > 0
          ? Math.max(...projSessions.map((s) => sessionTs(s)))
          : p.createdAt || 0;
      const days = (now - latest) / (1000 * 60 * 60 * 24);

      // 完结项目豁免休眠：按活跃时间进入今天/本周/更早
      if (p.status === "completed" || projSessions.length === 0) {
        if (days <= 1) today.push(p);
        else if (days <= 7) week.push(p);
        else earlier.push(p);
        continue;
      }
      if (days <= 1) today.push(p);
      else if (days <= 7) week.push(p);
      else if (days <= 30) dormant.push(p);
      else archived.push(p);
    }
    return {
      pinnedProjects: pinned,
      todayProjects: today,
      weekProjects: week,
      earlierProjects: earlier,
      dormantProjects: dormant,
      archivedProjects: archived,
    };
  }, [projects, sessionsOfProject, sessionTs]);

  useEffect(() => {
    if (!contextMenuId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenuId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [contextMenuId]);

  // P0-2：全局 `/` 聚焦项目搜索（输入控件内不拦截）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      e.preventDefault();
      if (collapsed) {
        onToggleCollapsed();
        window.setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }, 0);
        return;
      }
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchInputRef, collapsed, onToggleCollapsed]);

  const highlightMatch = (text: string, query: string) => {
    if (!query) return text;
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const idx = lowerText.indexOf(lowerQuery);
    if (idx !== -1) {
      return (
        <>
          {text.slice(0, idx)}
          <span className="bg-yellow-200 dark:bg-yellow-800 text-yellow-900 dark:text-yellow-100 rounded px-0.5">
            {text.slice(idx, idx + query.length)}
          </span>
          {text.slice(idx + query.length)}
        </>
      );
    }
    if (isPinyinQuery(lowerQuery)) {
      const pinyin = toPinyinInitials(text);
      const pinyinIdx = pinyin.indexOf(lowerQuery);
      if (pinyinIdx !== -1) {
        return (
          <>
            {text.slice(0, pinyinIdx)}
            <span className="bg-yellow-200 dark:bg-yellow-800 text-yellow-900 dark:text-yellow-100 rounded px-0.5">
              {text.slice(pinyinIdx, pinyinIdx + lowerQuery.length)}
            </span>
            {text.slice(pinyinIdx + lowerQuery.length)}
          </>
        );
      }
    }
    return text;
  };

  const getActivityBadge = (projectId: string) => {
    const projSessions = sessionsOfProject(projectId);
    if (projSessions.length === 0) return null;
    const latest = Math.max(...projSessions.map((s) => sessionTs(s)));
    const hours = (Date.now() - latest) / (1000 * 60 * 60);
    if (hours < 24)
      return { dotColor: "bg-green-500", labelKey: "projects.badgeToday" };
    if (hours < 168)
      return { dotColor: "bg-yellow-500", labelKey: "projects.badgeThisWeek" };
    return { dotColor: "bg-gray-400", labelKey: "projects.badgeEarlier" };
  };

  const renderGroupHeader = (labelKey: string) => (
    <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500 bg-gray-50 dark:bg-gray-800/30 border-b border-gray-100 dark:border-gray-800">
      {t(labelKey)}
    </div>
  );

  const renderProjectItem = (p: Workspace) => {
    const displayName =
      sanitizeProjectDisplayName(p.name) || t("projects.untitled");
    const badge = getActivityBadge(p.id);
    const matchedSessionTitle = projectSearchHits.get(p.id)?.sessionTitle;
    const backendProject = backendProjects.find((b) => b.id === p.id);
    const autonomyEnabled = backendProject?.autonomyEnabled === true;
    const isCompleted = p.status === "completed";
    const isEditing = editingId === p.id;

    const submitRename = () => {
      if (editName.trim()) updateWorkspace(p.id, { name: editName.trim() });
      setEditingId(null);
    };

    return (
      <div key={p.id} className="relative group">
        {isEditing ? (
          <div className="px-3 py-2 border-b border-gray-100 dark:border-gray-800">
            <input
              type="text"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={submitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitRename();
                if (e.key === "Escape") setEditingId(null);
              }}
              className="w-full text-sm px-2 py-1 border border-blue-400 rounded bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-200 focus:outline-none"
              autoFocus
            />
          </div>
        ) : (
          <div className="flex items-stretch border-b border-gray-100 dark:border-gray-800">
            <button
              onClick={() => onSelectProject(p.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                menuTriggerRef.current = e.currentTarget;
                setContextMenuId(contextMenuId === p.id ? null : p.id);
              }}
              className={`flex-1 min-w-0 text-left px-3 py-2 transition-colors ${
                selectedProjectId === p.id
                  ? "bg-gray-100 dark:bg-gray-800 border-l-2 border-l-blue-600 dark:border-l-blue-500"
                  : "hover:bg-gray-50 dark:hover:bg-gray-800/50"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <DashboardIcon
                  size={14}
                  className="text-gray-400 dark:text-gray-500 flex-shrink-0"
                />
                <span
                  title={displayName}
                  className={`text-sm font-medium line-clamp-2 break-words flex-1 ${
                    isCompleted
                      ? "text-gray-400 dark:text-gray-500 line-through"
                      : "text-gray-800 dark:text-gray-200"
                  }`}
                >
                  {p.pinned && <span className="mr-1">📌</span>}
                  {highlightMatch(displayName, searchQuery)}
                </span>
              </div>
              <div className="flex items-center gap-2 mt-0.5 ml-6">
                <span className="text-xs text-gray-400 dark:text-gray-500">
                  {t("projects.sessionCount", {
                    count: sessionsOfProject(p.id).length,
                  })}
                </span>
                {badge && !isCompleted && (
                  <span
                    className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${badge.dotColor}`}
                    title={t(badge.labelKey)}
                    aria-label={t(badge.labelKey)}
                  />
                )}
                {!autonomyEnabled && !isCompleted && (
                  <span
                    className="text-amber-500 dark:text-amber-400 flex-shrink-0"
                    title={t("projects.autonomyPaused")}
                    aria-label={t("projects.autonomyPaused")}
                  >
                    <svg
                      className="w-2.5 h-2.5"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <rect x="6" y="5" width="4" height="14" />
                      <rect x="14" y="5" width="4" height="14" />
                    </svg>
                  </span>
                )}
              </div>
              {matchedSessionTitle && (
                <div
                  className="mt-0.5 ml-6 text-[10px] text-gray-400 dark:text-gray-500 truncate"
                  title={matchedSessionTitle}
                >
                  <span>{t("projects.matchedSessionPrefix")}</span>
                  {highlightMatch(matchedSessionTitle, searchQuery)}
                </div>
              )}
            </button>
            <button
              type="button"
              aria-label={t("projects.moreActionsFor", { name: displayName })}
              aria-haspopup="menu"
              aria-expanded={contextMenuId === p.id}
              title={t("projects.moreActions")}
              onClick={(e) => {
                e.stopPropagation();
                menuTriggerRef.current = e.currentTarget;
                setContextMenuId(contextMenuId === p.id ? null : p.id);
              }}
              className="mr-1 my-1.5 w-7 shrink-0 self-start rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
            >
              ⋮
            </button>
          </div>
        )}

        {contextMenuId === p.id && (
          <>
            <div
              className="fixed inset-0 z-10"
              onClick={() => setContextMenuId(null)}
            />
            <ProjectActionsMenu
              project={p}
              backendProject={backendProject}
              onClose={() => setContextMenuId(null)}
              className="absolute right-2 top-8 z-20"
              triggerRef={menuTriggerRef}
              onRename={(project) => {
                setEditingId(project.id);
                setEditName(project.name);
              }}
              onRelocate={onRequestRelocate}
              onToggleAutonomy={onToggleAutonomy}
              onToggleComplete={(project) => {
                if (project.status === "completed")
                  uncompleteWorkspace(project.id);
                else completeWorkspace(project.id);
              }}
              onTogglePin={(project) => togglePinWorkspace(project.id)}
              onUndoCreate={(project) => {
                void (async () => {
                  const backendDeleted = await deleteProject(project.id);
                  if (!backendDeleted) {
                    alert(t("projects.deleteBackendFailed"));
                    return;
                  }
                  deleteWorkspace(project.id);
                })();
              }}
              onDelete={onRequestDelete}
            />
          </>
        )}
      </div>
    );
  };

  if (collapsed) {
    return (
      <aside className="w-12 border-r border-gray-200 dark:border-gray-700 flex flex-col items-center gap-2 py-2 flex-shrink-0 bg-white dark:bg-gray-900">
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={t("projects.expandList")}
          title={t("projects.expandList")}
          className="p-1.5 rounded-lg text-gray-400 hover:text-blue-600 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        >
          <DashboardIcon size={18} />
        </button>
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={t("projects.expandList")}
          title={t("projects.expandList")}
          className="p-1 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
        >
          <ChevronRightIcon size={14} />
        </button>
      </aside>
    );
  }

  return (
    <aside className="w-56 border-r border-gray-200 dark:border-gray-700 flex flex-col flex-shrink-0 bg-white dark:bg-gray-900">
      <div className="flex items-center justify-between px-3 py-3 border-b border-gray-200 dark:border-gray-700">
        <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-200 flex items-center gap-1.5">
          <DashboardIcon
            size={16}
            className="text-gray-500 dark:text-gray-400"
          />
          {t("projects.title")}
        </h2>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleCollapsed}
            className="p-1 text-gray-400 hover:text-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors"
            title={t("projects.collapseList")}
            aria-label={t("projects.collapseList")}
          >
            <ChevronLeftIcon size={14} />
          </button>
          <button
            onClick={onCreateProject}
            className="p-1 text-gray-400 hover:text-blue-600 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors"
            title={t("projects.newProject")}
            aria-label={t("projects.newProject")}
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
          </button>
        </div>
      </div>

      <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700">
        <div className="relative">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && searchQuery) setSearchQuery("");
            }}
            placeholder={t("projects.searchPlaceholder")}
            aria-label={t("projects.searchPlaceholder")}
            className="w-full pl-7 pr-7 py-1.5 text-xs border border-gray-200 dark:border-gray-700 rounded-md bg-gray-50 dark:bg-gray-800 text-gray-700 dark:text-gray-300 placeholder-gray-400 focus:outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
          />
          <svg
            className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
            />
          </svg>
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label={t("projects.clearSearch")}
              title={t("projects.clearSearch")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            >
              <svg
                className="w-3 h-3"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            </button>
          )}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-1">
          <span className="text-[10px] text-gray-400 dark:text-gray-500 truncate">
            {searchQuery.trim()
              ? t("projects.searchCount", {
                  count: projects.length,
                  total: allProjects.length,
                })
              : t("projects.totalProjects", { count: allProjects.length })}
          </span>
          <button
            type="button"
            onClick={() =>
              setSortMode((mode) => (mode === "recent" ? "name" : "recent"))
            }
            aria-label={
              sortMode === "recent"
                ? t("projects.sortByName")
                : t("projects.sortByRecent")
            }
            title={
              sortMode === "recent"
                ? t("projects.sortByName")
                : t("projects.sortByRecent")
            }
            className="text-[10px] text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 px-1 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 shrink-0"
          >
            {sortMode === "recent"
              ? t("projects.sortRecentShort")
              : t("projects.sortNameShort")}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {projects.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-center px-3">
            <DashboardIcon
              size={32}
              className="mb-2 text-gray-300 dark:text-gray-600"
            />
            {searchQuery.trim() ? (
              <>
                <p className="text-xs text-gray-400 dark:text-gray-500">
                  {t("projects.noMatchQuery", { query: searchQuery })}
                </p>
                <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-1">
                  {t("projects.noMatchHint")}
                </p>
              </>
            ) : (
              <>
                <p className="text-xs text-gray-400 dark:text-gray-500">
                  {t("projects.noProjects")}
                </p>
                <button
                  onClick={onCreateProject}
                  className="mt-2 text-xs text-blue-600 dark:text-blue-500 hover:text-blue-700 dark:hover:text-blue-400"
                >
                  {t("projects.createFirst")}
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            {pinnedProjects.length > 0 && (
              <>
                {renderGroupHeader("projects.groupPinned")}
                {pinnedProjects.map(renderProjectItem)}
              </>
            )}
            {todayProjects.length > 0 && (
              <>
                {renderGroupHeader("projects.badgeToday")}
                {todayProjects.map(renderProjectItem)}
              </>
            )}
            {weekProjects.length > 0 && (
              <>
                {renderGroupHeader("projects.badgeThisWeek")}
                {weekProjects.map(renderProjectItem)}
              </>
            )}
            {earlierProjects.length > 0 && (
              <>
                {renderGroupHeader("projects.badgeEarlier")}
                {earlierProjects.map(renderProjectItem)}
              </>
            )}

            {dormantProjects.length > 0 && (
              <>
                <button
                  onClick={() => setDormantExpanded(!dormantExpanded)}
                  className="w-full text-left px-3 py-1.5 text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 bg-gray-50 dark:bg-gray-800/30 border-b border-gray-100 dark:border-gray-800 flex items-center gap-1"
                >
                  <span className="text-[10px]">
                    {dormantExpanded ? "▾" : "▸"}
                  </span>
                  {t("projects.dormantCount", {
                    count: dormantProjects.length,
                  })}
                </button>
                {dormantExpanded && dormantProjects.map(renderProjectItem)}
              </>
            )}

            {archivedProjects.length > 0 && !showArchived && (
              <button
                onClick={() => setShowArchived(true)}
                className="w-full text-left px-3 py-2 text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              >
                {t("projects.viewArchived", {
                  count: archivedProjects.length,
                })}
              </button>
            )}
            {showArchived && archivedProjects.length > 0 && (
              <>
                <div className="px-3 py-1 text-[10px] text-gray-400 bg-gray-50 dark:bg-gray-800/30 border-b border-gray-100 dark:border-gray-800">
                  {t("projects.archived")}
                </div>
                {archivedProjects.map(renderProjectItem)}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
