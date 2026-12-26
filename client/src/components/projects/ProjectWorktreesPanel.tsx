/**
 * Phase 4.5：项目工作树面板（只读列表：Local/Worktree、分支、head、dirty 状态）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  listProjectWorktrees,
  type ProjectWorktreesResult,
} from "@/services/projectService";

export function ProjectWorktreesPanel({ projectId }: { projectId: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<ProjectWorktreesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listProjectWorktrees(projectId)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((e) => {
        if (!cancelled) {
          setData(null);
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (loading) {
    return (
      <div className="p-4 text-xs text-gray-400">
        {t("projects.worktreesLoading")}
      </div>
    );
  }
  if (error) {
    return (
      <div className="p-4 text-xs text-red-600 dark:text-red-400">{error}</div>
    );
  }
  if (!data || !data.isGitRepo || data.worktrees.length === 0) {
    return (
      <div className="p-4 text-xs text-gray-500 dark:text-gray-400">
        {t("projects.worktreesEmpty")}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 p-2 text-xs">
      <div className="text-gray-500 dark:text-gray-400">
        {t("projects.worktreesHint")}
      </div>
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {data.worktrees.map((worktree) => (
          <li key={worktree.path} className="py-2">
            <div className="flex items-center gap-2">
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  worktree.isMain
                    ? "bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300"
                    : "bg-purple-50 text-purple-600 dark:bg-purple-900/30 dark:text-purple-300"
                }`}
              >
                {worktree.isMain
                  ? t("projects.worktreeLocal")
                  : t("projects.worktreeLabel")}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-gray-700 dark:text-gray-300">
                {worktree.branch ?? t("projects.worktreeDetached")}
              </span>
              {worktree.dirty && (
                <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
                  {t("projects.worktreeDirty")}
                </span>
              )}
              {!worktree.exists && (
                <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                  {t("projects.worktreeMissing")}
                </span>
              )}
            </div>
            <div className="mt-1 break-all font-mono text-[10px] text-gray-400 dark:text-gray-500">
              {worktree.path}
            </div>
            {worktree.head && (
              <div className="mt-0.5 font-mono text-[10px] text-gray-400 dark:text-gray-500">
                {worktree.head.slice(0, 8)}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
