/**
 * Phase 4.5：项目工作树面板（只读列表：Local/Worktree、分支、head、dirty 状态）。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  handoffProjectWorktree,
  listProjectWorktrees,
  removeProjectWorktree,
  runProjectWorktreeAction,
  type ProjectWorktreesResult,
} from "@/services/projectService";
import ConfirmDialog from "@/components/common/ConfirmDialog";
import { sseService } from "@/services/sseService";

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function normalizeWorktreePathForMatch(path: string): string {
  let normalized = path.trim().replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Za-z]:\//.test(normalized)) normalized = normalized.toLowerCase();
  return normalized;
}

export function ProjectWorktreesPanel({ projectId }: { projectId: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<ProjectWorktreesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionDiff, setActionDiff] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const pollInFlightRef = useRef(false);
  const [pendingRemove, setPendingRemove] = useState<{
    worktreePath: string;
    branch: string | null;
    snapshot: boolean;
  } | null>(null);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !pollInFlightRef.current) {
        setReloadTick((n) => n + 1);
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [projectId]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (!document.hidden && !pollInFlightRef.current) {
        setReloadTick((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [projectId]);

  useEffect(() => {
    const onWorktreesChanged = (data: Record<string, unknown>) => {
      if (data?.projectId !== projectId) return;
      if (!document.hidden && !pollInFlightRef.current) {
        setReloadTick((n) => n + 1);
      }
    };
    sseService.on("project:worktrees_changed", onWorktreesChanged);
    return () => {
      sseService.off("project:worktrees_changed", onWorktreesChanged);
    };
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    pollInFlightRef.current = true;
    setLoading(true);
    setError(null);
    listProjectWorktrees(projectId)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        pollInFlightRef.current = false;
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, reloadTick]);

  const handleHandoff = async (worktreePath: string) => {
    setBusyPath(worktreePath);
    setActionError(null);
    setActionDiff(null);
    setActionMessage(null);
    try {
      const result = await handoffProjectWorktree(projectId, worktreePath);
      if (!result.ok) {
        setActionError(result.error ?? result.message);
        if (result.diff) setActionDiff(result.diff);
        return;
      }
      setActionMessage(result.message);
      setReloadTick((n) => n + 1);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyPath(null);
    }
  };

  const handleRunAction = async (
    worktreePath: string,
    action: string,
  ) => {
    setBusyPath(worktreePath);
    setActionError(null);
    setActionDiff(null);
    setActionMessage(null);
    try {
      const result = await runProjectWorktreeAction(
        projectId,
        worktreePath,
        action,
      );
      if (!result.ok) {
        setActionError(result.message);
        return;
      }
      setActionMessage(result.message);
      setReloadTick((n) => n + 1);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyPath(null);
    }
  };

  const handleRemove = async (worktreePath: string, snapshot = false) => {
    setBusyPath(worktreePath);
    setActionError(null);
    setActionDiff(null);
    setActionMessage(null);
    try {
      const result = snapshot
        ? await removeProjectWorktree(projectId, worktreePath, {
            snapshot: true,
          })
        : await removeProjectWorktree(projectId, worktreePath);
      setActionMessage(result.message);
      setReloadTick((n) => n + 1);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyPath(null);
    }
  };

  if (!data) {
    if (loading) {
      return (
        <div className="p-4 text-xs text-gray-400">
          {t("projects.worktreesLoading")}
        </div>
      );
    }
    if (error) {
      return (
        <div className="p-4 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      );
    }
  }
  if (!data || !data.isGitRepo || data.worktrees.length === 0) {
    return (
      <div className="p-4 text-xs text-gray-500 dark:text-gray-400">
        {t("projects.worktreesEmpty")}
      </div>
    );
  }

  const renderWorktreeLastRun = (worktreePath: string) => {
    const target = normalizeWorktreePathForMatch(worktreePath);
    const run =
      data.environment?.lastRuns?.find(
        (item) =>
          normalizeWorktreePathForMatch(item.worktreePath) === target,
      ) ??
      (data.environment?.lastRun &&
      normalizeWorktreePathForMatch(data.environment.lastRun.worktreePath) ===
        target
        ? data.environment.lastRun
        : undefined);
    if (!run) return null;
    return (
      <div className="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-gray-400 dark:text-gray-500">
        <span
          className={
            run.ok
              ? "text-green-600 dark:text-green-400"
              : "text-red-600 dark:text-red-400"
          }
        >
          {run.ok ? "✓" : "✗"}
        </span>
        <span>
          {t("projects.worktreeEnvLastRunRow", {
            phase: run.action ? `${run.phase}:${run.action}` : run.phase,
            result: run.ok
              ? t("projects.worktreeEnvOk")
              : t("projects.worktreeEnvFailed"),
          })}
        </span>
        {!run.ok && run.reason && <span>({run.reason})</span>}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-2 p-2 text-xs">
      <div className="text-gray-500 dark:text-gray-400">
        {t("projects.worktreesHint")}
      </div>
      {error && (
        <div className="rounded bg-red-50 p-2 text-red-600 dark:bg-red-900/20 dark:text-red-400">
          {error}
        </div>
      )}
      {actionError && (
        <div className="rounded bg-red-50 p-2 text-red-600 dark:bg-red-900/20 dark:text-red-400">
          <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
            {actionError}
          </div>
          {actionDiff && (
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-black/5 p-1 font-mono text-[10px] dark:bg-black/30">
              {actionDiff}
            </pre>
          )}
        </div>
      )}
      {actionMessage && (
        <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-green-50 p-2 text-green-700 dark:bg-green-900/20 dark:text-green-400">
          {actionMessage}
        </div>
      )}
      {data.environment?.configured && (
        <div className="rounded border border-gray-200 p-2 text-[11px] text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <div>{t("projects.worktreeEnvConfigured")}</div>
          {data.environment.lastRun && (
            <div className="mt-1 flex items-center gap-1">
              <span
                className={
                  data.environment.lastRun.ok
                    ? "text-green-600 dark:text-green-400"
                    : "text-red-600 dark:text-red-400"
                }
              >
                {data.environment.lastRun.ok ? "✓" : "✗"}
              </span>
              <span>
                {t("projects.worktreeEnvLastRun", {
                  phase: data.environment.lastRun.action
                    ? `${data.environment.lastRun.phase}:${data.environment.lastRun.action}`
                    : data.environment.lastRun.phase,
                  result: data.environment.lastRun.ok
                    ? t("projects.worktreeEnvOk")
                    : t("projects.worktreeEnvFailed"),
                })}
              </span>
              {!data.environment.lastRun.ok &&
                data.environment.lastRun.reason && (
                  <span className="text-red-600 dark:text-red-400">
                    ({data.environment.lastRun.reason})
                  </span>
                )}
              <span className="ml-auto shrink-0 text-gray-400 dark:text-gray-500">
                {t("projects.worktreeEnvLastRunWorktree")}
              </span>
              <span
                className="max-w-[45%] truncate font-mono text-gray-500 dark:text-gray-400"
                title={data.environment.lastRun.worktreePath}
              >
                {data.environment.lastRun.worktreePath
                  ? baseName(data.environment.lastRun.worktreePath)
                  : t("projects.worktreeEnvLastRunUnknown")}
              </span>
            </div>
          )}
          <div className="mt-1 flex flex-wrap gap-1">
            {data.environment.setup && (
              <span className="rounded bg-blue-50 px-1.5 py-0.5 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300">
                setup
              </span>
            )}
            {data.environment.cleanup && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
                cleanup
              </span>
            )}
            {data.environment.retainWorktrees && (
              <span className="rounded bg-red-50 px-1.5 py-0.5 text-red-600 dark:bg-red-900/30 dark:text-red-300">
                {t("projects.worktreeEnvRetain")}
              </span>
            )}
            {data.environment.actions.map((action) => (
              <span
                key={action}
                className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
              >
                {action}
              </span>
            ))}
          </div>
        </div>
      )}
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
              {worktree.dirty === true && (
                <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
                  {t("projects.worktreeDirty")}
                </span>
              )}
              {worktree.dirty === null && (
                <span
                  className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300"
                  title={worktree.dirtyError}
                >
                  {t("projects.worktreeDirtyUnknown")}
                </span>
              )}
              {!worktree.exists && (
                <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                  {t("projects.worktreeMissing")}
                </span>
              )}
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="min-w-0 flex-1 break-all font-mono text-[10px] text-gray-400 dark:text-gray-500">
                {worktree.path}
              </span>
              {!worktree.isMain && worktree.exists && (
                <>
                  <button
                    type="button"
                    disabled={busyPath !== null}
                    onClick={() => void handleHandoff(worktree.path)}
                    className="shrink-0 rounded border border-gray-200 px-1.5 py-0.5 text-[10px] text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    {t("projects.worktreeHandoff")}
                  </button>
                  {worktree.dirty === true && (
                    <button
                      type="button"
                      disabled={busyPath !== null}
                      onClick={() =>
                        setPendingRemove({
                          worktreePath: worktree.path,
                          branch: worktree.branch,
                          snapshot: true,
                        })
                      }
                      className="shrink-0 rounded border border-amber-200 px-1.5 py-0.5 text-[10px] text-amber-600 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-700 dark:text-amber-400 dark:hover:bg-amber-900/20"
                    >
                      {t("projects.worktreeSnapshotRemove")}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyPath !== null}
                    onClick={() =>
                      setPendingRemove({
                        worktreePath: worktree.path,
                        branch: worktree.branch,
                        snapshot: false,
                      })
                    }
                    className="shrink-0 rounded border border-gray-200 px-1.5 py-0.5 text-[10px] text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-gray-700 dark:text-red-400 dark:hover:bg-red-900/20"
                  >
                    {t("projects.worktreeRemove")}
                  </button>
                </>
              )}
            </div>
            {worktree.exists &&
              (data.environment?.actions.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  <span className="text-[10px] text-gray-400 dark:text-gray-500">
                    {t("projects.worktreeActionsLabel")}
                  </span>
                  {data.environment?.actions.map((action) => (
                    <button
                      key={action}
                      type="button"
                      disabled={busyPath !== null}
                      aria-label={`${t("projects.worktreeRunAction")} ${action}`}
                      onClick={() =>
                        void handleRunAction(worktree.path, action)
                      }
                      className="rounded border border-gray-200 px-1.5 py-0.5 text-[10px] text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                    >
                      ▶ {action}
                    </button>
                  ))}
                </div>
              )}
            {worktree.head && (
              <div className="mt-0.5 font-mono text-[10px] text-gray-400 dark:text-gray-500">
                {worktree.head.slice(0, 8)}
              </div>
            )}
            {renderWorktreeLastRun(worktree.path)}
          </li>
        ))}
      </ul>
      {data.snapshots && data.snapshots.length > 0 && (
        <div className="rounded border border-gray-200 p-2 text-[11px] text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <div className="font-medium">
            {t("projects.worktreeSnapshotsTitle")}
          </div>
          <ul className="mt-1 divide-y divide-gray-100 dark:divide-gray-800">
            {data.snapshots.map((snapshot) => (
              <li key={snapshot.hash} className="flex items-center gap-2 py-1">
                <span
                  className="shrink-0 font-mono text-gray-600 dark:text-gray-300"
                  title={snapshot.hash}
                >
                  {snapshot.hash.slice(0, 8)}
                </span>
                <span
                  className="min-w-0 flex-1 truncate"
                  title={snapshot.subject}
                >
                  {snapshot.subject}
                </span>
                <span
                  className="shrink-0 font-mono text-[10px] text-gray-400 dark:text-gray-500"
                  title={snapshot.committedAt}
                >
                  {snapshot.committedAt.slice(0, 10)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.cleanupHistory && data.cleanupHistory.length > 0 && (
        <div className="rounded border border-gray-200 p-2 text-[11px] text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <div className="font-medium">
            {t("projects.worktreeCleanupHistoryTitle")}
          </div>
          <ul className="mt-1 divide-y divide-gray-100 dark:divide-gray-800">
            {data.cleanupHistory.map((record) => {
              const statusLabel =
                record.status === "removed"
                  ? t("projects.worktreeCleanupRemoved")
                  : record.status === "retained"
                    ? t("projects.worktreeCleanupRetained")
                    : t("projects.worktreeCleanupFailed");
              const statusClass =
                record.status === "removed"
                  ? "bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300"
                  : record.status === "retained"
                    ? "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
                    : "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300";
              return (
                <li
                  key={`${record.worktreePath}:${record.recordedAt}`}
                  className="py-1"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${statusClass}`}
                    >
                      {statusLabel}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-mono"
                      title={record.worktreePath}
                    >
                      {baseName(record.worktreePath)}
                    </span>
                    {record.snapshot && (
                      <span
                        className="shrink-0 font-mono text-[10px] text-gray-400 dark:text-gray-500"
                        title={record.snapshot}
                      >
                        {record.snapshot.slice(0, 8)}
                      </span>
                    )}
                    <span
                      className="shrink-0 font-mono text-[10px] text-gray-400 dark:text-gray-500"
                      title={new Date(record.recordedAt).toISOString()}
                    >
                      {new Date(record.recordedAt).toISOString().slice(0, 10)}
                    </span>
                  </div>
                  {record.reason && (
                    <div
                      className="truncate font-mono text-[10px] text-gray-400 dark:text-gray-500"
                      title={record.reason}
                    >
                      {record.reason}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {pendingRemove && (
        <ConfirmDialog
          open
          title={t("projects.worktreeRemoveConfirmTitle")}
          message={`${t("projects.worktreeRemoveConfirmMessage")} ${
            pendingRemove.worktreePath
          }${pendingRemove.branch ? ` (${pendingRemove.branch})` : ""}`}
          confirmText={t("projects.worktreeRemoveConfirmAction")}
          cancelText={t("projects.worktreeRemoveCancel")}
          variant="danger"
          onConfirm={() => {
            const pending = pendingRemove;
            setPendingRemove(null);
            void handleRemove(pending.worktreePath, pending.snapshot);
          }}
          onCancel={() => setPendingRemove(null)}
        />
      )}
    </div>
  );
}
