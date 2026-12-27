import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

export interface LogDialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  titleText?: string;
  headerActions?: ReactNode;
  footer?: ReactNode;
  isDark?: boolean;
  maxWidthClass?: string;
  children: ReactNode;
}

/**
 * 共享日志详情弹窗基础件（Phase 2 收敛）：
 * 统一 Portal、dialog/aria-modal 语义、Esc/遮罩关闭、焦点陷阱与恢复、
 * 背景滚动锁、可滚动内容区与统一头部操作/footer。
 */
export function LogDialog({
  open,
  onClose,
  title,
  titleText,
  headerActions,
  footer,
  isDark = false,
  maxWidthClass = "max-w-2xl",
  children,
}: LogDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previousActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const node = dialogRef.current;

    const getFocusable = (): HTMLElement[] => {
      if (!node) return [];
      return Array.from(
        node.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (element) =>
          !element.hasAttribute("disabled") &&
          element.getAttribute("aria-hidden") !== "true",
      );
    };

    const focusTimer = window.setTimeout(() => {
      const items = getFocusable();
      (items[0] ?? node)?.focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = getFocusable();
      if (items.length === 0) {
        event.preventDefault();
        node?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !node?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !node?.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousActive?.focus?.();
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const content = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
        tabIndex={-1}
        className={`w-full ${maxWidthClass} max-h-[85vh] flex flex-col overflow-hidden rounded-lg shadow-xl ${
          isDark
            ? "bg-gray-800 border border-gray-700"
            : "bg-white border border-gray-200"
        }`}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className={`shrink-0 px-4 py-3 border-b flex items-center justify-between gap-2 ${
            isDark ? "border-gray-700" : "border-gray-200"
          }`}
        >
          <div
            className={`min-w-0 font-medium ${isDark ? "text-gray-100" : "text-gray-900"}`}
          >
            {title}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {headerActions}
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className={`p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 ${
                isDark ? "text-gray-400" : "text-gray-500"
              }`}
            >
              ×
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>

        {footer && (
          <div
            className={`shrink-0 px-4 py-3 border-t ${
              isDark ? "border-gray-700" : "border-gray-200"
            }`}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
