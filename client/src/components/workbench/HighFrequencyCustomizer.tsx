/**
 * HighFrequencyCustomizer — 从工作台选择并排序左侧高频区功能
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import { useRootStore } from "@/stores/root-store";
import { selectEnabledModules } from "@/stores/selectors";
import {
  customizableNavEntries,
  toEnabledModuleIds,
  type NavEntry,
} from "@/config/navRegistry";
import { useHighFrequencyNavStore } from "@/stores/highFrequencyNavStore";

interface HighFrequencyCustomizerProps {
  open: boolean;
  onClose: () => void;
}

export default function HighFrequencyCustomizer({
  open,
  onClose,
}: HighFrequencyCustomizerProps) {
  const { t } = useTranslation();
  const enabledModules = useRootStore(useShallow(selectEnabledModules));
  const enabledModuleIds = useMemo(
    () => toEnabledModuleIds(enabledModules),
    [enabledModules],
  );
  const selectedIds = useHighFrequencyNavStore((s) => s.selectedIds);
  const toggle = useHighFrequencyNavStore((s) => s.toggle);
  const move = useHighFrequencyNavStore((s) => s.move);
  const reset = useHighFrequencyNavStore((s) => s.reset);
  const [query, setQuery] = useState("");

  const candidates = useMemo(
    () => customizableNavEntries(enabledModuleIds),
    [enabledModuleIds],
  );
  const candidateMap = useMemo(
    () => new Map(candidates.map((entry) => [entry.id, entry])),
    [candidates],
  );
  const selectedEntries = useMemo(
    () =>
      selectedIds
        .map((id) => candidateMap.get(id))
        .filter((entry): entry is NavEntry => entry !== undefined),
    [selectedIds, candidateMap],
  );
  const filteredCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (entry) =>
        t(entry.labelKey).toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q),
    );
  }, [candidates, query, t]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
      data-testid="high-frequency-customizer"
    >
      <div
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-4 dark:border-gray-700">
          <div>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {t("workbench.highFreqTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
              {t("workbench.highFreqSubtitle")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-1 text-lg leading-none text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
            aria-label={t("workbench.highFreqDone")}
          >
            ✕
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          <section>
            <h3 className="mb-2 text-xs font-medium text-gray-500 dark:text-gray-400">
              {t("workbench.highFreqSelected")} ({selectedEntries.length})
            </h3>
            {selectedEntries.length === 0 ? (
              <div className="rounded-md border border-dashed border-gray-200 px-3 py-4 text-center text-xs text-gray-400 dark:border-gray-600 dark:text-gray-500">
                {t("workbench.highFreqEmpty")}
              </div>
            ) : (
              <div className="space-y-1" data-testid="highfreq-selected-list">
                {selectedEntries.map((entry, index) => {
                  const Icon = entry.icon;
                  return (
                    <div
                      key={entry.id}
                      className="flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 dark:border-gray-600 dark:bg-gray-900"
                      data-testid={`highfreq-selected-${entry.id}`}
                    >
                      <Icon size={15} />
                      <span className="truncate text-xs text-gray-700 dark:text-gray-200">
                        {t(entry.labelKey)}
                      </span>
                      <div className="ml-auto flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={index === 0}
                          onClick={() => move(entry.id, -1)}
                          title={t("workbench.highFreqMoveUp")}
                          aria-label={t("workbench.highFreqMoveUp")}
                          className="rounded px-1.5 py-0.5 text-xs text-gray-500 hover:bg-white disabled:opacity-30 dark:text-gray-400 dark:hover:bg-gray-700"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          disabled={index === selectedEntries.length - 1}
                          onClick={() => move(entry.id, 1)}
                          title={t("workbench.highFreqMoveDown")}
                          aria-label={t("workbench.highFreqMoveDown")}
                          className="rounded px-1.5 py-0.5 text-xs text-gray-500 hover:bg-white disabled:opacity-30 dark:text-gray-400 dark:hover:bg-gray-700"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => toggle(entry.id)}
                          className="rounded px-1.5 py-0.5 text-xs text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20"
                        >
                          {t("workbench.highFreqRemove")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-medium text-gray-500 dark:text-gray-400">
                {t("workbench.highFreqAvailable")}
              </h3>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("workbench.highFreqSearchPlaceholder")}
                className="ml-auto h-7 w-48 rounded-md border border-gray-200 bg-gray-50 px-2 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
              />
            </div>
            {filteredCandidates.length === 0 ? (
              <p className="py-4 text-center text-xs text-gray-400 dark:text-gray-500">
                {t("workbench.highFreqSearchEmpty")}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {filteredCandidates.map((entry) => {
                  const Icon = entry.icon;
                  const pinned = selectedIds.includes(entry.id);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => toggle(entry.id)}
                      aria-pressed={pinned}
                      data-testid={`highfreq-candidate-${entry.id}`}
                      className={`flex items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                        pinned
                          ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-200"
                          : "border-gray-200 text-gray-600 hover:border-blue-300 hover:bg-blue-50 dark:border-gray-600 dark:text-gray-300 dark:hover:border-blue-700 dark:hover:bg-gray-700"
                      }`}
                    >
                      <Icon size={15} />
                      <span className="truncate">{t(entry.labelKey)}</span>
                      <span
                        className={`ml-auto text-sm ${
                          pinned
                            ? "text-amber-500"
                            : "text-gray-300 dark:text-gray-500"
                        }`}
                      >
                        {pinned ? "★" : "☆"}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div className="flex items-center justify-between border-t border-gray-200 px-5 py-3 dark:border-gray-700">
          <button
            type="button"
            onClick={reset}
            data-testid="highfreq-reset"
            className="rounded-lg px-2.5 py-1.5 text-xs text-gray-500 transition-colors hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            {t("workbench.highFreqReset")}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
          >
            {t("workbench.highFreqDone")}
          </button>
        </div>
      </div>
    </div>
  );
}
