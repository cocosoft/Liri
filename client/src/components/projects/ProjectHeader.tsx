/**
 * 项目详情中栏头部（标题 / 搜索聚焦 / 右栏开关 / 项目操作菜单）。
 *
 * P2-1：从 ProjectsPage 抽出。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeftIcon, ChevronRightIcon, SearchIcon } from "@/assets/icons";
import type { Workspace } from "@/stores/root-store/types";
import type { ProjectListItem } from "@/services/projectService";
import { ProjectActionsMenu } from "@/components/projects/ProjectActionsMenu";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";

interface Props {
  project: Workspace;
  backendProject?: ProjectListItem;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onFocusSearch: () => void;
  onRename: (project: Workspace) => void;
  onRequestRelocate: (
    project: Workspace,
    backendProject?: ProjectListItem,
  ) => void;
  onToggleAutonomy: (projectId: string, enabled: boolean) => void;
  onToggleComplete: (project: Workspace) => void;
  onTogglePin: (project: Workspace) => void;
  onUndoCreate: (project: Workspace) => void;
  onRequestDelete: (project: Workspace) => void;
}

export function ProjectHeader({
  project,
  backendProject,
  rightPanelOpen,
  onToggleRightPanel,
  onFocusSearch,
  onRename,
  onRequestRelocate,
  onToggleAutonomy,
  onToggleComplete,
  onTogglePin,
  onUndoCreate,
  onRequestDelete,
}: Props) {
  const { t } = useTranslation();
  const displayName =
    sanitizeProjectDisplayName(project.name) || t("projects.untitled");
  const [showMenu, setShowMenu] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!showMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowMenu(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showMenu]);

  return (
    <header className="flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
      <div className="flex items-center gap-2 min-w-0">
        <span
          title={displayName}
          className="text-base font-medium text-gray-800 dark:text-gray-100 line-clamp-2 break-words"
        >
          {displayName}
        </span>
      </div>
      <div className="flex items-center gap-1 text-gray-500 dark:text-gray-400">
        <button
          onClick={onFocusSearch}
          className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
          title={t("common.search")}
          aria-label={t("common.search")}
        >
          <SearchIcon size={16} />
        </button>
        <button
          onClick={onToggleRightPanel}
          className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
          title={
            rightPanelOpen
              ? t("projects.hideRightPanel")
              : t("projects.showRightPanel")
          }
          aria-label={
            rightPanelOpen
              ? t("projects.hideRightPanel")
              : t("projects.showRightPanel")
          }
          aria-pressed={rightPanelOpen}
        >
          {rightPanelOpen ? (
            <ChevronRightIcon size={16} />
          ) : (
            <ChevronLeftIcon size={16} />
          )}
        </button>
        <div className="relative">
          <button
            onClick={(e) => {
              menuTriggerRef.current = e.currentTarget;
              setShowMenu((v) => !v);
            }}
            className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            title={t("projects.projectActions")}
            aria-label={t("projects.projectActions")}
            aria-haspopup="menu"
            aria-expanded={showMenu}
          >
            <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="5" cy="12" r="1.5" />
              <circle cx="12" cy="12" r="1.5" />
              <circle cx="19" cy="12" r="1.5" />
            </svg>
          </button>
          {showMenu && (
            <>
              <div
                className="fixed inset-0 z-20"
                onClick={() => setShowMenu(false)}
              />
              <ProjectActionsMenu
                project={project}
                backendProject={backendProject}
                onClose={() => setShowMenu(false)}
                className="absolute right-0 top-full mt-1 z-30"
                triggerRef={menuTriggerRef}
                onRename={onRename}
                onRelocate={onRequestRelocate}
                onToggleAutonomy={onToggleAutonomy}
                onToggleComplete={onToggleComplete}
                onTogglePin={onTogglePin}
                onUndoCreate={onUndoCreate}
                onDelete={onRequestDelete}
              />
            </>
          )}
        </div>
      </div>
    </header>
  );
}
