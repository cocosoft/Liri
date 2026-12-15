/**
 * 项目操作菜单（列表项右键 / 中栏头部「⋮」共用）。
 *
 * P2-1：从 ProjectsPage 抽出；只负责菜单渲染，动作由调用方注入。
 */
import { useEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { Workspace } from "@/stores/root-store/types";
import type { ProjectListItem } from "@/services/projectService";

const MENU_ITEM_CLASS =
  "w-full text-left px-3 py-1.5 text-xs hover:bg-gray-100 dark:hover:bg-gray-700";

export interface ProjectActionsMenuProps {
  project: Workspace;
  backendProject?: ProjectListItem;
  onClose: () => void;
  onRename: (project: Workspace) => void;
  onRelocate: (project: Workspace, backendProject?: ProjectListItem) => void;
  onToggleAutonomy: (projectId: string, enabled: boolean) => void;
  onToggleComplete: (project: Workspace) => void;
  onTogglePin: (project: Workspace) => void;
  onUndoCreate: (project: Workspace) => void;
  onDelete: (project: Workspace) => void;
  className?: string;
  /** 菜单关闭后归还焦点的触发按钮 */
  triggerRef?: RefObject<HTMLElement | null>;
}

export function ProjectActionsMenu({
  project,
  backendProject,
  onClose,
  onRename,
  onRelocate,
  onToggleAutonomy,
  onToggleComplete,
  onTogglePin,
  onUndoCreate,
  onDelete,
  className = "",
  triggerRef,
}: ProjectActionsMenuProps) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);

  // 打开后焦点进入第一项；关闭后归还触发按钮（P2-2 焦点管理）
  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
      ?.focus();
    const trigger = triggerRef?.current;
    return () => {
      if (!trigger?.isConnected) return;
      // 延迟到本帧提交完成后再判定：菜单项动作可能同时挂载新的聚焦元素
      // （如「重命名」的内联输入框 autoFocus）。无条件归还会把刚挂载的编辑框
      // 挤 blur，触发 onBlur 以未改动值误提交（2026-12-16 浏览器实测缺陷）。
      // 仅当焦点因卸载落回 body 时才归还触发按钮。
      setTimeout(() => {
        const active = document.activeElement;
        if (!active || active === document.body) trigger.focus();
      }, 0);
    };
  }, [triggerRef]);

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]',
      ) ?? [],
    );
    if (items.length === 0) return;
    e.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowDown") next = (current + 1) % items.length;
    else if (e.key === "ArrowUp")
      next = (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const autonomyEnabled = backendProject?.autonomyEnabled === true;
  const isCompleted = project.status === "completed";
  const canUndo =
    Date.now() - (project.autoCreatedAt ?? project.createdAt) < 30 * 60 * 1000;

  return (
    <div
      ref={menuRef}
      role="menu"
      onKeyDown={handleMenuKeyDown}
      className={`bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1 min-w-[140px] ${className}`}
    >
      <button
        role="menuitem"
        onClick={() => {
          onRename(project);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-gray-700 dark:text-gray-300`}
      >
        {t("projects.rename")}
      </button>
      <button
        role="menuitem"
        onClick={() => {
          onRelocate(project, backendProject);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-gray-700 dark:text-gray-300`}
      >
        {t("projects.relocate")}
      </button>
      <button
        role="menuitem"
        onClick={() => {
          onToggleAutonomy(project.id, !autonomyEnabled);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-gray-700 dark:text-gray-300`}
      >
        {autonomyEnabled
          ? t("projects.pauseAutonomy")
          : t("projects.resumeAutonomy")}
      </button>
      <button
        role="menuitem"
        onClick={() => {
          onToggleComplete(project);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-gray-700 dark:text-gray-300`}
      >
        {isCompleted ? t("projects.uncomplete") : t("projects.markComplete")}
      </button>
      <button
        role="menuitem"
        onClick={() => {
          onTogglePin(project);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-gray-700 dark:text-gray-300`}
      >
        {project.pinned ? t("projects.unpin") : t("projects.pin")}
      </button>
      {canUndo && (
        <button
          role="menuitem"
          onClick={() => {
            onUndoCreate(project);
            onClose();
          }}
          className={`${MENU_ITEM_CLASS} text-amber-600 dark:text-amber-400`}
        >
          {t("projects.undoCreate")}
        </button>
      )}
      <button
        role="menuitem"
        onClick={() => {
          onDelete(project);
          onClose();
        }}
        className={`${MENU_ITEM_CLASS} text-red-600 dark:text-red-400`}
      >
        {t("common.delete")}
      </button>
    </div>
  );
}
