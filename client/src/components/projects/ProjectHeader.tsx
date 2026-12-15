/**
 * 项目详情中栏头部（标题 / 搜索聚焦 / 右栏开关 / 项目操作菜单）。
 *
 * P2-1：从 ProjectsPage 抽出。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeftIcon, ChevronRightIcon } from "@/assets/icons";
import type { Workspace } from "@/stores/root-store/types";
import type { ProjectListItem } from "@/services/projectService";
import { ProjectActionsMenu } from "@/components/projects/ProjectActionsMenu";
import { sanitizeProjectDisplayName } from "@/utils/projectDisplay";

interface Props {
  project: Workspace;
  backendProject?: ProjectListItem;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  /** 2026-12-05：返回「项目」模块首页 */
  onBack: () => void;
  /** 2026-12-05：详情页内联重命名（原由左侧项目列表承载） */
  editing: boolean;
  editName: string;
  onEditNameChange: (value: string) => void;
  onSubmitRename: () => void;
  onCancelRename: () => void;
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
  onBack,
  editing,
  editName,
  onEditNameChange,
  onSubmitRename,
  onCancelRename,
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
    <header className="relative z-40 flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={onBack}
          className="shrink-0 rounded-lg p-1.5 text-gray-500 transition-colors hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800"
          title={t("projects.backToProjects")}
          aria-label={t("projects.backToProjects")}
        >
          <ChevronLeftIcon size={16} />
        </button>
        {editing ? (
          <input
            type="text"
            value={editName}
            onChange={(e) => onEditNameChange(e.target.value)}
            onBlur={onSubmitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") onSubmitRename();
              if (e.key === "Escape") onCancelRename();
            }}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            className="min-w-0 flex-1 rounded border border-blue-400 bg-white px-2 py-1 text-base font-medium text-gray-800 outline-none dark:bg-gray-800 dark:text-gray-100"
          />
        ) : (
          <span
            title={displayName}
            className="text-base font-medium text-gray-800 dark:text-gray-100 line-clamp-2 break-words"
          >
            {displayName}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1 text-gray-500 dark:text-gray-400">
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
