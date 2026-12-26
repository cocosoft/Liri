/**
 * Phase 4.3：应用内目录选择器（Tauri 原生对话框不可用时兜底）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  directoryPickerService,
  type DirectoryPickerListing,
} from "@/services/directoryPickerService";

export function DirectoryPickerModal({
  open,
  initialPath,
  onCancel,
  onSelect,
}: {
  open: boolean;
  initialPath?: string;
  onCancel: () => void;
  onSelect: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [listing, setListing] = useState<DirectoryPickerListing | null>(null);
  const [pathInput, setPathInput] = useState(initialPath ?? "");
  const [newName, setNewName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPathInput(initialPath ?? "");
    setListing(null);
    setError(null);
    setNewName("");
    let cancelled = false;
    setLoading(true);
    directoryPickerService
      .list(initialPath || undefined)
      .then((result) => {
        if (cancelled) return;
        setListing(result);
        setPathInput(result.path);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, initialPath]);

  if (!open) return null;

  const goTo = async (target?: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await directoryPickerService.list(target);
      setListing(result);
      setPathInput(result.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async () => {
    if (!listing || !newName.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const created = await directoryPickerService.createDirectory(
        listing.path,
        newName,
      );
      setNewName("");
      await goTo(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.workspaceChip.pickerTitle")}
    >
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl bg-white p-4 shadow-xl dark:bg-gray-900">
        <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">
          {t("chat.workspaceChip.pickerTitle")}
        </h3>

        <div className="mt-3 flex items-center gap-1">
          <input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            aria-label={t("chat.workspaceChip.pickerPath")}
            className="min-w-0 flex-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
          />
          <button
            type="button"
            onClick={() => void goTo(pathInput || undefined)}
            disabled={loading}
            className="rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {t("chat.workspaceChip.pickerGo")}
          </button>
        </div>

        {error && (
          <div className="mt-2 rounded bg-red-50 p-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
            {error}
          </div>
        )}

        {listing && (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px]">
              {listing.parent && (
                <button
                  type="button"
                  onClick={() => void goTo(listing.parent ?? undefined)}
                  className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-500 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
                >
                  {t("chat.workspaceChip.pickerUp")}
                </button>
              )}
              {listing.roots.map((root) => (
                <button
                  key={root.path}
                  type="button"
                  onClick={() => void goTo(root.path)}
                  className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-500 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
                >
                  {root.name}
                </button>
              ))}
            </div>

            <div className="mt-2 min-h-0 flex-1 overflow-y-auto rounded border border-gray-200 dark:border-gray-700">
              {loading ? (
                <div className="p-3 text-xs text-gray-400">
                  {t("chat.workspaceChip.pickerLoading")}
                </div>
              ) : listing.entries.length === 0 ? (
                <div className="p-3 text-xs text-gray-400">
                  {t("chat.workspaceChip.pickerEmpty")}
                </div>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800">
                  {listing.entries.map((entry) => (
                    <li key={entry.path}>
                      <button
                        type="button"
                        onClick={() => void goTo(entry.path)}
                        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
                      >
                        <span className="text-gray-400">📁</span>
                        <span className="truncate">{entry.name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-2 flex items-center gap-1">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("chat.workspaceChip.pickerNewPlaceholder")}
                aria-label={t("chat.workspaceChip.pickerNewPlaceholder")}
                className="min-w-0 flex-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
              />
              <button
                type="button"
                disabled={loading || !newName.trim()}
                onClick={() => void handleCreate()}
                className="rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
              >
                {t("chat.workspaceChip.pickerCreate")}
              </button>
            </div>
          </>
        )}

        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-gray-200 px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {t("chat.workspaceChip.pickerCancel")}
          </button>
          <button
            type="button"
            disabled={!listing || loading}
            onClick={() => listing && onSelect(listing.path)}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {t("chat.workspaceChip.pickerSelect")}
          </button>
        </div>
      </div>
    </div>
  );
}
