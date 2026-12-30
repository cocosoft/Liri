import { useCallback, useEffect, useState } from "react";
import { sessionService } from "../../services/sessionService";
import { sseService } from "../../services/sseService";
import { useSessionStore } from "../../stores/sessionStore";
import { toastError } from "../../stores/toastStore";
import { handleClientError } from "../../utils/handleError";
import { describeRecoveryDecision } from "../../utils/recoveryDecision";

interface RecoveryCandidate {
  sessionId: string;
  title?: string;
  checkpointId: string;
  phase: string;
  stopType: string;
  age: number;
  mode: "resume" | "ask" | "off";
  attempts: number;
  settled: boolean;
  pendingApprovals?: number;
  decision: { action: "resume" | "ask" | "skip"; reason: string };
}

/** 2026-12-26（DSH recovery card）：侧栏待恢复会话候选卡片 */
export default function RecoveryCandidatesPanel() {
  const [candidates, setCandidates] = useState<RecoveryCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await sessionService.listRecoveryCandidates();
      setCandidates(result.candidates);
      setLoadError(null);
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : "加载待恢复会话失败";
      setLoadError(message);
      handleClientError(
        err,
        { module: "ui:recovery-candidates", action: "list" },
        "warn",
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // issue #2432：跟随会话状态事件刷新候选面板
  useEffect(() => {
    const onSessionChanged = () => void load();
    sseService.on("session:meta_updated", onSessionChanged);
    sseService.on("session:deleted", onSessionChanged);
    return () => {
      sseService.off("session:meta_updated", onSessionChanged);
      sseService.off("session:deleted", onSessionChanged);
    };
  }, [load]);

  if (candidates.length === 0 && !loadError) return null;

  const handleDecision = async (
    sessionId: string,
    input: { settled?: boolean; resetAttempts?: boolean },
  ) => {
    setBusyId(sessionId);
    try {
      await sessionService.setRecoveryDecision(sessionId, input);
      await load();
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : "更新恢复决策失败";
      toastError(new Error(message));
      handleClientError(
        err,
        { module: "ui:recovery-candidates", action: "decide" },
        "warn",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleOpen = async (sessionId: string) => {
    try {
      await useSessionStore.getState().switchSession(sessionId);
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : "打开会话失败";
      toastError(new Error(message));
      handleClientError(
        err,
        { module: "ui:recovery-candidates", action: "open" },
        "warn",
      );
    }
  };

  if (loadError && candidates.length === 0) {
    return (
      <div
        className="px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-[11px] text-red-600 dark:text-red-400"
        data-testid="recovery-candidates-panel"
      >
        <div role="alert">待恢复会话加载失败: {loadError}</div>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-1 px-1.5 py-0.5 rounded bg-white dark:bg-gray-700 text-blue-600 dark:text-blue-300"
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div
      className="px-3 py-2 border-b border-gray-200 dark:border-gray-700"
      data-testid="recovery-candidates-panel"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center justify-between w-full text-[11px] text-amber-700 dark:text-amber-300"
      >
        <span>待恢复会话 {candidates.length}</span>
        <span>{open ? "▾" : "▸"}</span>
      </button>
      {loadError && (
        <div
          role="alert"
          className="mt-1 text-[10px] text-red-600 dark:text-red-400"
        >
          刷新失败: {loadError}
          <button
            type="button"
            onClick={() => void load()}
            className="ml-1 underline"
          >
            重试
          </button>
        </div>
      )}
      {open && (
        <div className="mt-1.5 space-y-1.5 max-h-48 overflow-auto">
          {candidates.map((candidate) => (
            <div
              key={candidate.sessionId}
              className="p-1.5 rounded bg-amber-50 dark:bg-amber-900/20 text-[10px]"
            >
              <div className="font-medium text-gray-700 dark:text-gray-200 truncate">
                {candidate.title || candidate.sessionId}
              </div>
              <div className="text-gray-500 dark:text-gray-400">
                {describeRecoveryDecision(candidate.decision)}
                {candidate.attempts > 0 ? ` · 尝试 ${candidate.attempts}` : ""}
                {candidate.pendingApprovals
                  ? ` · 待审批 ${candidate.pendingApprovals}`
                  : ""}
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => void handleOpen(candidate.sessionId)}
                  className="px-1.5 py-0.5 rounded bg-white dark:bg-gray-700 text-blue-600 dark:text-blue-300"
                >
                  打开
                </button>
                <button
                  type="button"
                  disabled={busyId === candidate.sessionId}
                  onClick={() =>
                    void handleDecision(candidate.sessionId, {
                      resetAttempts: true,
                    })
                  }
                  className="px-1.5 py-0.5 rounded bg-white dark:bg-gray-700 disabled:opacity-40"
                >
                  重置计数
                </button>
                <button
                  type="button"
                  disabled={busyId === candidate.sessionId}
                  onClick={() =>
                    void handleDecision(candidate.sessionId, { settled: true })
                  }
                  className="px-1.5 py-0.5 rounded bg-white dark:bg-gray-700 disabled:opacity-40"
                >
                  标记已处理
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
