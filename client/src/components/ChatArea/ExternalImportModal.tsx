import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { sessionService } from "../../services/sessionService";
import { useSessionStore } from "../../stores/sessionStore";
import { handleClientError } from "../../utils/handleError";

interface ExternalImportModalProps {
  open: boolean;
  onClose: () => void;
}

interface ExternalCandidate {
  sourcePath: string;
  fileName: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
  title?: string;
  messageCount: number;
  skippedLines: number;
  alreadyImported: boolean;
}

/**
 * 2026-12-26（Phase 9 前后端连通性）：外部 Agent 会话导入 UI。
 * 对接 GET import-external/candidates 与 POST import-external。
 */
export default function ExternalImportModal({
  open,
  onClose,
}: ExternalImportModalProps) {
  const { t } = useTranslation();
  const [rootPath, setRootPath] = useState("");
  const [scanning, setScanning] = useState(false);
  const [candidates, setCandidates] = useState<ExternalCandidate[]>([]);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // #2730：支持 Esc 关闭（捕获阶段阻止背景快捷键误触发）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const handleScan = async () => {
    const root = rootPath.trim();
    if (!root) {
      setError(t("chat.externalImportRootRequired", "请输入要扫描的目录"));
      return;
    }
    setScanning(true);
    setError(null);
    setMessage(null);
    setCandidates([]);
    try {
      const result = await sessionService.discoverExternalSessions(root, {
        limit: 50,
      });
      setCandidates(result.candidates);
      if (result.candidates.length === 0) {
        setMessage(
          t("chat.externalImportNoCandidates", "未发现可导入的外部会话 JSONL"),
        );
      }
    } catch (err) {
      // issue #2134：保留后端错误 message，不再只显示通用文案
      const detail =
        err instanceof Error && err.message ? `: ${err.message}` : "";
      setError(
        `${t("chat.externalImportFailed", "扫描外部会话失败")}${detail}`,
      );
      handleClientError(
        err,
        { module: "ui:external-import", action: "scan" },
        "warn",
      );
    } finally {
      setScanning(false);
    }
  };

  const handleImport = async (candidate: ExternalCandidate) => {
    setBusyPath(candidate.sourcePath);
    setError(null);
    setMessage(null);
    try {
      const result = await sessionService.importExternalSession({
        sourcePath: candidate.sourcePath,
      });
      if (result.created) {
        setCandidates((prev) =>
          prev.map((item) =>
            item.sourcePath === candidate.sourcePath
              ? { ...item, alreadyImported: true }
              : item,
          ),
        );
        setMessage(
          t(
            "chat.externalImportDone",
            "已导入：{{title}}（{{count}} 条消息）",
            {
              title: result.title || candidate.title || candidate.fileName,
              count: result.importedCount ?? candidate.messageCount,
            },
          ),
        );
        // #2452：刷新失败单独告警，不误报为导入失败
        try {
          await useSessionStore.getState().loadSessions();
        } catch (refreshErr) {
          handleClientError(
            refreshErr,
            { module: "ui:external-import", action: "refreshAfterImport" },
            "warn",
          );
        }
      } else if (result.skipped) {
        setCandidates((prev) =>
          prev.map((item) =>
            item.sourcePath === candidate.sourcePath
              ? { ...item, alreadyImported: true }
              : item,
          ),
        );
        setMessage(t("chat.externalImportAlreadyImported", "该会话此前已导入"));
      }
    } catch (err) {
      const detail =
        err instanceof Error && err.message ? `: ${err.message}` : "";
      setError(
        `${t("chat.externalImportFailed", "导入外部会话失败")}${detail}`,
      );
      handleClientError(
        err,
        { module: "ui:external-import", action: "import" },
        "warn",
      );
    } finally {
      setBusyPath(null);
    }
  };

  const handleImportAll = async () => {
    const pending = candidates.filter((item) => !item.alreadyImported);
    if (pending.length === 0) return;
    setBusyPath("__all__");
    setError(null);
    setMessage(null);
    let created = 0;
    let failed = 0;
    for (const candidate of pending) {
      try {
        const result = await sessionService.importExternalSession({
          sourcePath: candidate.sourcePath,
        });
        if (result.created) created += 1;
        setCandidates((prev) =>
          prev.map((item) =>
            item.sourcePath === candidate.sourcePath
              ? { ...item, alreadyImported: true }
              : item,
          ),
        );
      } catch (err) {
        failed += 1;
        handleClientError(
          err,
          { module: "ui:external-import", action: "importAll" },
          "warn",
        );
      }
    }
    // #2452：loadSessions 失败不得跳过 busyPath 复位导致 UI 永久禁用
    try {
      await useSessionStore.getState().loadSessions();
    } catch (refreshErr) {
      handleClientError(
        refreshErr,
        { module: "ui:external-import", action: "refreshAfterImportAll" },
        "warn",
      );
    } finally {
      setBusyPath(null);
    }
    if (failed > 0) {
      setError(
        t(
          "chat.externalImportPartial",
          "导入完成：成功 {{created}}，失败 {{failed}}",
          { created, failed },
        ),
      );
    } else {
      setMessage(
        t("chat.externalImportBatchDone", "已导入 {{count}} 个外部会话", {
          count: created,
        }),
      );
    }
  };

  const pendingCount = candidates.filter(
    (item) => !item.alreadyImported,
  ).length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
      onClick={onClose}
      data-testid="external-import-modal"
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-4 w-[480px] max-w-[92vw] max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-medium text-gray-800 dark:text-gray-200 mb-2">
          {t("chat.externalImportTitle", "导入外部 Agent 会话")}
        </h3>
        <div className="text-[11px] text-gray-500 dark:text-gray-400 mb-2">
          {t(
            "chat.externalImportHint",
            "输入外部会话 JSONL 所在目录（支持 ~）。仅导入解析出的 user/assistant 消息，损坏行自动跳过。",
          )}
        </div>
        <div className="flex gap-1 mb-2">
          <input
            value={rootPath}
            onChange={(e) => setRootPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleScan();
            }}
            placeholder={t(
              "chat.externalImportRootPlaceholder",
              "例如 ~/.claude/projects",
            )}
            className="flex-1 min-w-0 px-2 py-1 text-xs rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
            data-testid="external-import-root"
          />
          <button
            type="button"
            disabled={scanning}
            onClick={() => void handleScan()}
            className="px-3 py-1 text-xs rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
          >
            {scanning
              ? t("chat.externalImportScanning", "扫描中…")
              : t("chat.externalImportScan", "扫描")}
          </button>
        </div>
        {error && (
          <div className="mb-2 text-[11px] text-red-600 dark:text-red-400">
            {error}
          </div>
        )}
        {message && (
          <div className="mb-2 text-[11px] text-green-700 dark:text-green-400">
            {message}
          </div>
        )}
        <div className="flex-1 overflow-auto space-y-1 min-h-[60px]">
          {candidates.map((candidate) => (
            <div
              key={candidate.sourcePath}
              className="p-2 rounded border border-gray-100 dark:border-gray-700 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className="font-medium text-gray-700 dark:text-gray-200 truncate"
                  title={candidate.sourcePath}
                >
                  {candidate.title || candidate.fileName}
                </span>
                <button
                  type="button"
                  disabled={candidate.alreadyImported || busyPath !== null}
                  onClick={() => void handleImport(candidate)}
                  className="flex-shrink-0 px-2 py-0.5 rounded bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300 disabled:opacity-40"
                >
                  {candidate.alreadyImported
                    ? t("chat.externalImportAlreadyImported", "已导入")
                    : busyPath === candidate.sourcePath
                      ? t("chat.externalImportImporting", "导入中…")
                      : t("chat.externalImportImport", "导入")}
                </button>
              </div>
              <div className="mt-0.5 text-[10px] text-gray-400 truncate">
                {candidate.sourcePath}
              </div>
              <div className="text-[10px] text-gray-500 dark:text-gray-400">
                {t(
                  "chat.externalImportStats",
                  "消息 {{messages}} · 跳过行 {{skipped}}",
                  {
                    messages: candidate.messageCount,
                    skipped: candidate.skippedLines,
                  },
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="flex justify-between items-center gap-2 mt-3">
          <button
            type="button"
            disabled={pendingCount === 0 || busyPath !== null}
            onClick={() => void handleImportAll()}
            className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
          >
            {busyPath === "__all__"
              ? t("chat.externalImportImporting", "导入中…")
              : t("chat.externalImportImportAll", "导入全部（{{count}}）", {
                  count: pendingCount,
                })}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300"
          >
            {t("common.close", "关闭")}
          </button>
        </div>
      </div>
    </div>
  );
}
