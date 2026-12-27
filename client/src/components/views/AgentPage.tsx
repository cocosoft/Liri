import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useAgentListStore, useAgentStore } from "../../stores/agent";
import { useNavigationStore } from "../../stores/navigationStore";
import { SkeletonCard } from "../common/Skeleton";
import { currentLocale } from "../../utils/format";

const TERMINAL_AGENT_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "lost",
]);
const CANCELLABLE_AGENT_TASK_STATUSES = new Set([
  "pending",
  "running",
  "blocked",
]);

function AgentPage() {
  const { t } = useTranslation();
  const {
    tasks,
    isLoading,
    error,
    taskProgress,
    taskLogs,
    taskLogsError,
    loadTasks,
    executeTask,
    deleteTask,
    recoverTask,
    cancelTask,
    getTaskProgress,
    getTaskLogs,
  } = useAgentStore();
  const setActivePage = useNavigationStore((s) => s.setActivePage);
  const navigate = useNavigate();
  const [taskName, setTaskName] = useState("");
  const [executing, setExecuting] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const expandedPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const executingRef = useRef(false);
  const expandedStatus = expandedId
    ? tasks.find((task) => task.id === expandedId)?.status
    : undefined;

  const stopExpandedPoll = () => {
    if (expandedPollRef.current) {
      clearInterval(expandedPollRef.current);
      expandedPollRef.current = null;
    }
  };

  useEffect(() => {
    void loadTasks();
    const interval = setInterval(() => {
      void loadTasks({ silent: true });
    }, 3000);
    return () => {
      clearInterval(interval);
      stopExpandedPoll();
    };
  }, []);

  useEffect(() => {
    if (expandedId && !tasks.some((task) => task.id === expandedId)) {
      setExpandedId(null);
    }
  }, [tasks, expandedId]);

  useEffect(() => {
    stopExpandedPoll();
    if (!expandedId) return;
    const current = useAgentListStore
      .getState()
      .tasks.find((t) => t.id === expandedId);
    if (!current) return;
    void getTaskLogs(expandedId);
    void getTaskProgress(expandedId);
    if (TERMINAL_AGENT_TASK_STATUSES.has(current.status)) return;
    expandedPollRef.current = setInterval(() => {
      const latest = useAgentListStore
        .getState()
        .tasks.find((t) => t.id === expandedId);
      if (!latest) {
        stopExpandedPoll();
        return;
      }
      if (TERMINAL_AGENT_TASK_STATUSES.has(latest.status)) {
        void getTaskLogs(expandedId);
        void getTaskProgress(expandedId);
        stopExpandedPoll();
        return;
      }
      void getTaskProgress(expandedId);
    }, 2000);
    return stopExpandedPoll;
  }, [expandedId, expandedStatus]);

  const handleExecute = async () => {
    const name = taskName.trim();
    if (!name || executing || isLoading || executingRef.current) return;
    executingRef.current = true;
    setExecuting(true);
    try {
      const ok = await executeTask(name, { runInBackground: true });
      if (ok) {
        // 仅当输入仍是本次提交的任务名时清空，保留用户在等待期间新输入的内容（issue #903）
        setTaskName((current) => (current.trim() === name ? "" : current));
      }
    } finally {
      executingRef.current = false;
      setExecuting(false);
    }
  };

  const handleDeleteTask = async (id: string) => {
    if (!window.confirm(t("agent.confirmDeleteTask"))) return;
    await deleteTask(id);
    if (
      expandedId === id &&
      !useAgentListStore.getState().tasks.some((task) => task.id === id)
    ) {
      setExpandedId(null);
    }
  };

  const statusColor: Record<string, string> = {
    pending:
      "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
    running: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
    blocked:
      "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
    completed:
      "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    failed: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
    killed: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-400",
    lost: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-400",
  };

  const statusText: Record<string, string> = {
    pending: t("agent.taskStatusPending"),
    running: t("agent.taskStatusRunning"),
    blocked: t("agent.taskStatusBlocked"),
    completed: t("agent.taskStatusCompleted"),
    failed: t("agent.taskStatusFailed"),
    killed: t("agent.taskStatusKilled"),
    lost: t("agent.taskStatusLost"),
  };

  return (
    <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      <div className="max-w-4xl mx-auto p-6">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            {t("agent.taskPageTitle")}
          </h2>
          <div className="flex items-center gap-2">
            {/* P0-4：与「Agent 管理」互相跳转，降低找不到角色配置的概率 */}
            <button
              onClick={() => navigate("/agent/roles")}
              className="px-3 py-1.5 text-sm bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 rounded"
            >
              {t("nav.agentManagement")}
            </button>
            <button
              onClick={() => setActivePage("chat")}
              className="px-3 py-1.5 text-sm bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 rounded"
            >
              {t("agent.backToChat")}
            </button>
          </div>
        </div>

        {error && (
          <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded text-sm text-red-600 dark:text-red-400">
            {error}
          </div>
        )}

        <div className="flex items-center gap-2 mb-4">
          <input
            type="text"
            value={taskName}
            onChange={(e) => setTaskName(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229 &&
                !executing
              ) {
                handleExecute();
              }
            }}
            placeholder={t("agent.taskNamePlaceholder")}
            className="flex-1 p-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            onClick={handleExecute}
            disabled={!taskName.trim() || isLoading || executing}
            className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 dark:disabled:bg-gray-600 text-white rounded-lg disabled:cursor-not-allowed"
          >
            {t("agent.runTask")}
          </button>
          <button
            onClick={() => void loadTasks()}
            disabled={isLoading}
            className="px-3 py-2 text-sm bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 rounded-lg disabled:opacity-50"
          >
            {t("common.refresh")}
          </button>
        </div>

        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
          {isLoading && tasks.length === 0 ? (
            <div className="p-4 space-y-3">
              <SkeletonCard count={3} />
            </div>
          ) : tasks.length === 0 ? (
            <div className="text-center py-12 text-gray-400 dark:text-gray-500">
              {t("tasks.noTasks")}
            </div>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-700/50">
              {tasks.map((task) => (
                <li key={task.id} className="px-4 py-3">
                  <div
                    className="flex items-center justify-between cursor-pointer"
                    onClick={() =>
                      setExpandedId(expandedId === task.id ? null : task.id)
                    }
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`shrink-0 text-xs px-2 py-0.5 rounded-full font-medium ${
                          statusColor[task.status] || ""
                        }`}
                      >
                        {statusText[task.status] || task.status}
                      </span>
                      <span className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                        {task.name || task.type || t("agent.unknownTask")}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {task.progress !== undefined && (
                        <div className="w-20 h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-blue-500 rounded-full transition-all"
                            style={{ width: `${task.progress}%` }}
                          />
                        </div>
                      )}
                      {CANCELLABLE_AGENT_TASK_STATUSES.has(task.status) && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            cancelTask(task.id);
                          }}
                          className="text-xs px-2 py-1 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800 rounded hover:bg-red-50 dark:hover:bg-red-900/30"
                        >
                          {t("common.cancel")}
                        </button>
                      )}
                      {task.status === "lost" && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void recoverTask(task.id);
                          }}
                          className="text-xs px-2 py-1 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800 rounded hover:bg-blue-50 dark:hover:bg-blue-900/30"
                        >
                          {t("agent.recoverTask")}
                        </button>
                      )}
                      {TERMINAL_AGENT_TASK_STATUSES.has(task.status) && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteTask(task.id);
                          }}
                          className="text-xs px-2 py-1 text-gray-600 dark:text-gray-400 border border-gray-200 dark:border-gray-700 rounded hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          {t("common.delete")}
                        </button>
                      )}
                      <span className="text-xs text-gray-400 dark:text-gray-500">
                        {expandedId === task.id ? "▲" : "▼"}
                      </span>
                    </div>
                  </div>

                  {expandedId === task.id && (
                    <div className="mt-3 space-y-2 border-t border-gray-100 dark:border-gray-700 pt-3">
                      {task.result && (
                        <div>
                          <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                            {t("agent.resultLabel")}
                          </span>
                          <p className="mt-0.5 text-xs text-gray-700 dark:text-gray-300 whitespace-pre-wrap">
                            {task.result}
                          </p>
                        </div>
                      )}
                      {task.error && (
                        <div>
                          <span className="text-xs font-medium text-red-500 dark:text-red-400">
                            {t("agent.errorLabel")}
                          </span>
                          <p className="mt-0.5 text-xs text-red-500 dark:text-red-400">
                            {task.error}
                          </p>
                        </div>
                      )}
                      {task.subTasks && task.subTasks.length > 0 && (
                        <div>
                          <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                            {t("agent.subTasksLabel", {
                              n: task.subTasks.length,
                            })}
                          </span>
                          <ul className="mt-1 space-y-1">
                            {task.subTasks.map((st, idx) => (
                              <li
                                key={idx}
                                className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400"
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                    st.status === "completed"
                                      ? "bg-green-400"
                                      : st.status === "running"
                                        ? "bg-blue-400"
                                        : st.status === "failed"
                                          ? "bg-red-400"
                                          : "bg-gray-300"
                                  }`}
                                />
                                <span className="truncate">{st.name}</span>
                                {st.status === "running" &&
                                  st.progress !== undefined && (
                                    <span className="text-gray-400">
                                      {st.progress}%
                                    </span>
                                  )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {taskLogsError && (
                        <p
                          className="text-xs text-red-500 dark:text-red-400"
                          role="alert"
                        >
                          {t("agent.logsLoadFailed")}
                        </p>
                      )}
                      {taskLogs.length > 0 && (
                        <div>
                          <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                            {t("agent.logsLabel", { n: taskLogs.length })}
                          </span>
                          <div className="mt-1 max-h-32 overflow-y-auto space-y-0.5">
                            {taskLogs.map((log, idx) => (
                              <p
                                key={idx}
                                className="text-xs text-gray-500 dark:text-gray-400 font-mono"
                              >
                                {log}
                              </p>
                            ))}
                          </div>
                        </div>
                      )}
                      {expandedId === task.id &&
                        taskProgress &&
                        taskProgress.agentId === task.id && (
                          <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded p-2">
                            <span className="text-xs font-medium text-blue-700 dark:text-blue-300">
                              {t("agent.realtimeProgress")}
                            </span>
                            <div className="mt-1 flex items-center gap-2">
                              <div className="flex-1 h-1.5 bg-blue-200 dark:bg-blue-800 rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-blue-500 rounded-full transition-all duration-500"
                                  style={{ width: `${taskProgress.progress}%` }}
                                />
                              </div>
                              <span className="text-xs text-blue-600 dark:text-blue-400 font-medium">
                                {taskProgress.progress}%
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-blue-600 dark:text-blue-400">
                              {taskProgress.message || taskProgress.state}
                            </p>
                          </div>
                        )}
                      <div className="flex items-center gap-3 text-xs text-gray-400 dark:text-gray-500 pt-1">
                        <span>
                          {new Date(task.created_at).toLocaleString(
                            currentLocale(),
                          )}
                        </span>
                        {task.tokenUsed !== undefined && (
                          <span>Token: {task.tokenUsed}</span>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export default AgentPage;
