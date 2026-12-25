/**
 * Office 多级历史版本菜单（阶段 2 边界补齐，2026-12-25）。
 * - 点击展开：拉取 GET /v1/doc/history?target=... 列出历史版本；
 * - 点击条目按 version 回滚（0=最近一次；不可恢复的新建条目置灰）；
 * - 加载/空/失败均如实展示。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeApi } from "../../../services/officeApi";
import type { DocHistoryVersion } from "../../../types/office";

function formatHistoryTime(timestamp: number): string {
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface OfficeUndoHistoryMenuProps {
  target: string;
  disabled?: boolean;
  onUndo: (version: number) => Promise<void> | void;
}

export function OfficeUndoHistoryMenu({
  target,
  disabled,
  onUndo,
}: OfficeUndoHistoryMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<DocHistoryVersion[]>([]);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
  }, [target]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [open]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await officeApi.listDocHistory(target);
      if (!res.ok) {
        setEntries([]);
        setError(res.error || t("office.undoHistoryFailed", "加载历史版本失败"));
        return;
      }
      setEntries(res.entries);
    } catch (err) {
      setEntries([]);
      setError(
        err instanceof Error
          ? err.message
          : t("office.undoHistoryFailed", "加载历史版本失败"),
      );
    } finally {
      setLoading(false);
    }
  }, [target, t]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    void load();
  };

  const handlePick = async (entry: DocHistoryVersion) => {
    if (disabled || !entry.restorable) return;
    setOpen(false);
    await onUndo(entry.version);
  };

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        type="button"
        data-testid="undo-history-toggle"
        onClick={toggle}
        disabled={disabled}
        title={t("office.undoHistory", "历史版本")}
        aria-label={t("office.undoHistory", "历史版本")}
        aria-haspopup="menu"
        aria-expanded={open}
        className="px-1 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 disabled:opacity-40"
      >
        ▾
      </button>
      {open && (
        <div
          role="menu"
          data-testid="undo-history-menu"
          className="absolute right-0 top-full z-30 mt-1 w-60 rounded-md border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          {loading ? (
            <div className="px-3 py-2 text-xs text-gray-500 dark:text-gray-400">
              {t("office.undoHistoryLoading", "加载历史版本…")}
            </div>
          ) : error ? (
            <div
              data-testid="undo-history-error"
              className="px-3 py-2 text-xs text-red-600 dark:text-red-400"
            >
              {error}
            </div>
          ) : entries.length === 0 ? (
            <div
              data-testid="undo-history-empty"
              className="px-3 py-2 text-xs text-gray-500 dark:text-gray-400"
            >
              {t("office.undoHistoryEmpty", "暂无历史版本")}
            </div>
          ) : (
            <ul className="max-h-64 overflow-y-auto">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`undo-history-item-${entry.version}`}
                    disabled={disabled || !entry.restorable}
                    onClick={() => void handlePick(entry)}
                    title={
                      entry.restorable
                        ? t("office.undoToBeforeHint", "回滚到此次编辑前")
                        : t(
                            "office.undoNotRestorable",
                            "该次为新建文件，无更早版本可恢复",
                          )
                    }
                    className="flex w-full flex-col items-start px-3 py-1.5 text-left text-xs hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-gray-700"
                  >
                    <span className="w-full truncate text-gray-800 dark:text-gray-200">
                      {entry.version === 0
                        ? `${t("office.undoVersionLatest", "最近一次")} · `
                        : ""}
                      {entry.label ||
                        entry.operation ||
                        t("office.undoVersionEdit", "编辑")}
                    </span>
                    <span className="text-[10px] text-gray-500 dark:text-gray-400">
                      {formatHistoryTime(entry.timestamp)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export default OfficeUndoHistoryMenu;
