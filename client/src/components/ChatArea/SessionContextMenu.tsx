/**
 * 会话右键上下文菜单
 *
 * 从 SessionHistorySidebar 中提取，包含：
 * - 重命名、复制 ID、固定/取消固定
 * - 导出 JSON / Markdown
 * - 压缩、查看详情
 */
import { useRef, useState, useLayoutEffect, useEffect } from "react";
import { useTranslation } from "react-i18next";

interface SessionContextMenuProps {
  x: number;
  y: number;
  sessionId: string;
  isPinned: boolean;
  onRename: (sessionId: string) => void;
  onCopyId: (sessionId: string) => void;
  onExport: (sessionId: string, format: "json" | "md") => void;
  /** 2026-12-25：复制跨会话 canonical mention */
  onCopyReference?: (sessionId: string) => void;
  /** 2026-12-25：服务端脱敏转录导出（JSON） */
  onExportTranscript?: (sessionId: string) => void;
  /** 2026-12-25：服务端脱敏转录导出（Markdown） */
  onExportTranscriptMarkdown?: (sessionId: string) => void;
  onTogglePin: (sessionId: string) => void;
  onCompact?: (sessionId: string) => void;
  onShowDetail?: (sessionId: string) => void;
  /** 2026-12-25：归档/取消归档 */
  isArchived?: boolean;
  onToggleArchive?: (sessionId: string) => void;
  /** 2026-12-26（Phase 17）：异常会话恢复 */
  isAbnormal?: boolean;
  onRecoverStale?: (sessionId: string) => void;
  /** issue #2456：键盘 Escape / 关闭菜单回调 */
  onClose?: () => void;
}

function SessionContextMenu({
  x,
  y,
  sessionId,
  isPinned,
  onRename,
  onCopyId,
  onExport,
  onCopyReference,
  onExportTranscript,
  onExportTranscriptMarkdown,
  onTogglePin,
  onCompact,
  onShowDetail,
  isArchived = false,
  onToggleArchive,
  isAbnormal = false,
  onRecoverStale,
  onClose,
}: SessionContextMenuProps) {
  const { t } = useTranslation();
  // P3-6 修复：菜单位置按实际尺寸钳制到视口内——原实现直接 style={{left:x,top:y}}，
  // 靠右/靠下右键时菜单被窗口裁切（部分按钮不可见/不可点）。
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // issue #2456：键盘可访问性（初始聚焦、方向键移动、Escape 关闭）
  useEffect(() => {
    const items =
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    items?.[0]?.focus();
  }, [x, y, sessionId]);

  useEffect(() => {
    if (!onClose) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose?.();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]',
      ) ?? [],
    );
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : (current + delta + items.length) % items.length;
    items[next]?.focus();
  };

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const maxLeft = window.innerWidth - rect.width - margin;
    const maxTop = window.innerHeight - rect.height - margin;
    setPos({
      left: Math.max(margin, Math.min(x, maxLeft)),
      top: Math.max(margin, Math.min(y, maxTop)),
    });
  }, [x, y]);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("chat.sessionActions", "会话操作")}
      tabIndex={-1}
      className="fixed z-50 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl py-1 min-w-[160px]"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleMenuKeyDown}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => onRename(sessionId)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      >
        ✏️ {t("chat.renameSession", "重命名")}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => onCopyId(sessionId)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      >
        📋 {t("chat.copySessionId", "复制会话 ID")}
      </button>
      {onCopyReference && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onCopyReference(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          🔗 {t("chat.copySessionReference", "复制会话引用")}
        </button>
      )}
      {onShowDetail && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onShowDetail(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          ℹ️ {t("chat.viewDetails", "查看详情")}
        </button>
      )}
      <div className="border-t border-gray-100 dark:border-gray-700 my-1" />
      <button
        type="button"
        role="menuitem"
        onClick={() => onExport(sessionId, "json")}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      >
        📤 {t("chat.exportMetaAsJson", "导出元数据（JSON）")}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => onExport(sessionId, "md")}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      >
        📝 {t("chat.exportMetaAsMarkdown", "导出元数据（Markdown）")}
      </button>
      {onExportTranscript && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onExportTranscript(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          🧾 {t("chat.exportTranscriptRedacted", "导出脱敏转录（JSON）")}
        </button>
      )}
      {onExportTranscriptMarkdown && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onExportTranscriptMarkdown(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          📝{" "}
          {t(
            "chat.exportTranscriptRedactedMarkdown",
            "导出脱敏转录（Markdown）",
          )}
        </button>
      )}
      <div className="border-t border-gray-100 dark:border-gray-700 my-1" />
      {isAbnormal && onRecoverStale && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onRecoverStale(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/30 transition-colors"
          data-testid="recover-stale-session"
        >
          🛠️ {t("chat.recoverStaleSession", "恢复异常会话")}
        </button>
      )}
      {onCompact && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onCompact(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          🗜️ {t("chat.compactSession", "压缩会话")}
        </button>
      )}
      {onToggleArchive && (
        <button
          type="button"
          role="menuitem"
          onClick={() => onToggleArchive(sessionId)}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        >
          🗂️{" "}
          {isArchived
            ? t("chat.unarchiveSession", "取消归档")
            : t("chat.archiveSession", "归档会话")}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => onTogglePin(sessionId)}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
      >
        📌{" "}
        {isPinned
          ? t("chat.unpin", "取消固定")
          : t("chat.pinToTop", "固定到顶部")}
      </button>
    </div>
  );
}

export default SessionContextMenu;
