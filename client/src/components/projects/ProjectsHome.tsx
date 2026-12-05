/**
 * ProjectsHome — 「项目」模块首页（/projects）。
 *
 * 2026-12-05（用户裁定）：单击侧栏「项目」直达模块首页，**平铺全部项目**；
 * 进入单个项目后不再显示其它项目列表。
 *
 * 数据源与详情页同源（`useUserProjects`），本组件只做展示与本地搜索。
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { DashboardIcon, SearchIcon } from "@/assets/icons";
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";
import type { Workspace } from "@/stores/root-store/types";
import { WORKSPACE_STATUS_COMPLETED } from "@/stores/root-store/types";
import {
  isPinyinQuery,
  toPinyinInitials,
} from "@/utils/projectSearch";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";
import { groupProjects } from "@/utils/projectGrouping";

interface Props {
  projects: Workspace[];
  onOpen: (projectId: string) => void;
  onCreate: () => void;
  /** 后端项目目录首次加载中（显示占位，避免先展示本地残留再跳变） */
  loading?: boolean;
}

export function ProjectsHome({
  projects,
  onOpen,
  onCreate,
  loading = false,
}: Props) {
  const { t } = useTranslation();
  const chatSessions = useRootStore((s) => s.chatSessions);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    const pinyinQ = isPinyinQuery(q);
    return projects.filter((p) => {
      const name = sanitizeProjectDisplayName(p.name).toLowerCase();
      return (
        name.includes(q) || (pinyinQ && toPinyinInitials(name).includes(q))
      );
    });
  }, [projects, query]);

  const sessionCount = (projectId: string) =>
    chatSessions.filter((s) => sessionBelongsToProject(s, projectId)).length;

  // P2-5：休眠/归档仅作提示，不参与启动门禁（沿用与旧列表同一分组纯函数）。
  const dormantIds = useMemo(() => {
    const groups = groupProjects(projects, {
      now: Date.now(),
      sessionsOfProject: (projectId) =>
        chatSessions.filter((s) => sessionBelongsToProject(s, projectId)),
      sessionTs: (session) =>
        session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0,
    });
    return {
      dormant: new Set(groups.dormantProjects.map((p) => p.id)),
      archived: new Set(groups.archivedProjects.map((p) => p.id)),
    };
  }, [projects, chatSessions]);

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
          <div className="relative mb-4 max-w-sm">
            <SearchIcon
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("projects.searchPlaceholder")}
              aria-label={t("projects.searchPlaceholder")}
              className="w-full rounded-md border border-gray-200 bg-white py-1.5 pl-8 pr-3 text-sm text-gray-700 placeholder-gray-400 outline-none focus:border-blue-400 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
            />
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
                : t("projects.noMatchQuery", { query })}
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
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {filtered.map((project) => {
              const name =
                sanitizeProjectDisplayName(project.name) ||
                t("projects.untitled");
              const count = sessionCount(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => onOpen(project.id)}
                  className="group flex min-h-[112px] flex-col rounded-xl border border-gray-200 bg-white p-4 text-left transition-colors hover:border-blue-300 hover:bg-blue-50/40 dark:border-gray-700 dark:bg-gray-800 dark:hover:border-blue-600 dark:hover:bg-gray-700"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span
                      title={name}
                      className="line-clamp-2 break-words text-sm font-medium text-gray-800 group-hover:text-blue-700 dark:text-gray-100 dark:group-hover:text-blue-400"
                    >
                      {name}
                    </span>
                    {project.status === WORKSPACE_STATUS_COMPLETED ? (
                      <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                        {t("projects.completedBadge")}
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
                  {project.description?.trim() && (
                    <p className="mt-1 line-clamp-2 text-xs text-gray-500 dark:text-gray-400">
                      {project.description}
                    </p>
                  )}
                  <div className="mt-auto pt-3 text-[11px] text-gray-400 dark:text-gray-500">
                    {t("projects.sessionCount", { count })}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
