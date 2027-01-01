/**
 * 项目右栏：资料 / 编排 / 成果 / 讨论四个 Tab，以及 PDCA 任务轮询。
 *
 * P2-1：从 ProjectsPage 抽出，Tab 与 PDCA 状态由本组件自持；页面只控制显隐。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectMaterialsPanel } from "@/components/project/ProjectMaterialsPanel";
import { ProjectDeliverablesPanel } from "@/components/project/ProjectDeliverablesPanel";
import { ProjectRequirementsPanel } from "@/components/project/ProjectRequirementsPanel";
import { ProjectHistoryPanel } from "@/components/project/ProjectHistoryPanel";
import { ProjectWorkspaceFilesPanel } from "@/components/projects/ProjectWorkspaceFilesPanel";
import { ProjectWorktreesPanel } from "@/components/projects/ProjectWorktreesPanel";
import PlansPanel from "@/components/views/PlansPanel";
import PdcaPipeline from "@/components/Agent/PdcaPipeline";
import OrchestrationLivePanel from "@/components/Agent/OrchestrationLivePanel";
import { ProjectPdcaStartDialog } from "@/components/projects/ProjectPdcaStartDialog";
import { findLatestTaskCard } from "@/components/ChatArea/taskCardSnapshot";
import { UNFINISHED_TASK_STATUSES } from "@/components/ChatArea/usePdcaStartEntry";
import { useOrchestrationStore } from "@/stores/orchestrationStore";
import { useRootStore } from "@/stores/root-store";
import { useChatStore } from "@/stores/chat";
import { usePlanTaskStore } from "@/stores/planTaskStore";
import { pdcaService } from "@/services/planService";
import type { PdcaStatus } from "@/services/planService";
import { handleClientError } from "@/utils/handleError";
import {
  assessProjectPdcaGate,
  isTerminalProjectPdcaTask,
  PROJECT_PDCA_TERMINAL_LABEL_KEY,
  resolveProjectPdcaSession,
  selectActiveRootPdcaTasks,
  toOrchestrationSessionTitleSnippet,
} from "@/utils/projectPdca";
import {
  createProjectOrchestrationSession,
  ensureProjectSession,
} from "@/utils/projectSession";

/* ---------- PDCA 四阶段维度常量（1-5 P2，2026-09-04） ---------- */

/** phase → 四阶段维度序号（0=计划 1=执行 2=审查 3=决策）；未知 phase 不在此表 → 由展示回退原文 */
const PDCA_PHASE_TO_DIMENSION: Record<string, number> = {
  plan: 0,
  plan_pending: 0,
  stage_awaiting_approval: 0,
  execute: 1,
  review: 2,
  decide: 3,
};

const PDCA_STEP_LABEL_KEYS = [
  "projects.pdcaStepPlan",
  "projects.pdcaStepExecute",
  "projects.pdcaStepReview",
  "projects.pdcaStepDecide",
];

/** 待审批 phase（归入 Plan 维度，附加角标） */
const PDCA_AWAIT_APPROVAL = new Set([
  "plan_pending",
  "stage_awaiting_approval",
]);

const PDCA_TERMINAL_DOT: Record<string, string> = {
  completed: "bg-green-500",
  abort: "bg-gray-400",
  failed: "bg-red-500",
};

const PDCA_TERMINAL_TEXT: Record<string, string> = {
  completed: "text-green-600 dark:text-green-400",
  abort: "text-gray-500 dark:text-gray-400",
  failed: "text-red-500",
};

/** 行级四阶段迷你步进：已过段绿色、当前段蓝色加粗、未到段灰显 */
function PdcaPhaseStepper({ phase }: { phase: string }) {
  const { t } = useTranslation();
  const dim = PDCA_PHASE_TO_DIMENSION[phase];
  if (dim === undefined) return null;
  return (
    <div className="flex items-center text-[9px] leading-none">
      {PDCA_STEP_LABEL_KEYS.map((labelKey, i) => (
        <span key={labelKey} className="flex items-center">
          {i > 0 && (
            <span className="mx-0.5 text-gray-300 dark:text-gray-600">›</span>
          )}
          <span
            className={
              i < dim
                ? "text-green-600 dark:text-green-400"
                : i === dim
                  ? "text-blue-600 dark:text-blue-500 font-semibold"
                  : "text-gray-300 dark:text-gray-600"
            }
          >
            {t(labelKey)}
          </span>
        </span>
      ))}
    </div>
  );
}

interface Props {
  selectedProjectId: string | null;
  refreshKey?: number;
}

export function ProjectRightPanel({ selectedProjectId, refreshKey }: Props) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<string>("materials");
  const [pdcaTasks, setPdcaTasks] = useState<PdcaStatus[]>([]);
  /** 后端摘要列表的**总数**（items 受 limit 截断，标题计数用 total） */
  const [pdcaTotal, setPdcaTotal] = useState(0);
  const [pdcaError, setPdcaError] = useState<string | null>(null);
  const [selectedPdcaTaskId, setSelectedPdcaTaskId] = useState<string | null>(
    null,
  );
  /** P0-2：启动编排的描述弹窗与提交态 */
  const [showStartDialog, setShowStartDialog] = useState(false);
  const [startDescription, setStartDescription] = useState("");
  const [startSubmitting, setStartSubmitting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  /** 独立编排会话模式（新建专用会话，不影响当前对话）；默认开启 */
  const [dedicatedSession, setDedicatedSession] = useState(true);
  /** 准入门禁错误（列表查询失败 / 流式 / 会话不可用） */
  const [gateError, setGateError] = useState<string | null>(null);
  /** 启动成功后强制刷新一次列表 */
  const [reloadTick, setReloadTick] = useState(0);

  const worktrees = useRootStore((s) => s.worktrees);
  const currentSessionId = useRootStore((s) => s.currentSessionId);
  const chatSessions = useRootStore((s) => s.chatSessions);
  const streamControllers = useChatStore((s) => s.streamControllers);
  const pausedStreams = useChatStore((s) => s.pausedStreams);
  const project = selectedProjectId ? worktrees[selectedProjectId] : undefined;

  const streamingSessionIds = useMemo(
    () =>
      new Set([
        ...Object.keys(streamControllers),
        ...Object.keys(pausedStreams),
      ]),
    [streamControllers, pausedStreams],
  );

  // #2833：切换项目时重置编排选中态/启动弹窗/错误与提交态，避免跨项目残留旧任务
  useEffect(() => {
    setSelectedPdcaTaskId(null);
    setShowStartDialog(false);
    setStartDescription("");
    setStartSubmitting(false);
    setStartError(null);
    setGateError(null);
  }, [selectedProjectId]);

  // 编排 tab 可见时轮询 5s（其余 tab 清空状态）
  useEffect(() => {
    if (!selectedProjectId || tab !== "orchestration") {
      setPdcaTasks([]);
      setPdcaTotal(0);
      setPdcaError(null);
      setSelectedPdcaTaskId(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      pdcaService
        .list(selectedProjectId)
        .then((res) => {
          if (cancelled) return;
          const tasks = res.items;
          setPdcaTasks(tasks);
          setPdcaTotal(res.total);
          setPdcaError(null);
          // OBS（M3b-UI）：REST 列表作为状态快照 seed 到实时通道 store（断线重连补缺口）
          useOrchestrationStore.getState().replay(
            tasks
              .filter((task) => task.taskId && !isTerminalProjectPdcaTask(task))
              .map((task) => ({
                schemaVersion: 1,
                type: "pdca:stage:phase",
                time: Date.now(),
                taskId: task.taskId,
                planId: task.planId,
                projectId: task.projectId,
                data: {
                  stage: task.phase,
                  status: task.phase,
                  percent: task.progress?.percent,
                },
              })),
          );
        })
        .catch((e) => {
          if (cancelled) return;
          handleClientError(e, {
            module: "views:ProjectsPage",
            action: "load_pdca_list",
          });
          setPdcaError(t("projects.pdcaLoadFailed"));
        });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedProjectId, tab, t, reloadTick]);

  /** 活跃（非终态）与历史（终态 phase）分区；终态判断用常量表，禁止字符串前缀判断 */
  const { activePdcaTasks, historyPdcaTasks } = useMemo(() => {
    const active = pdcaTasks.filter((task) => !isTerminalProjectPdcaTask(task));
    const history = pdcaTasks.filter((task) => isTerminalProjectPdcaTask(task));
    return { activePdcaTasks: active, historyPdcaTasks: history };
  }, [pdcaTasks]);

  /** 进行中的主链编排（子阶段归并，不重复计数） */
  const activeRootTask = useMemo(
    () =>
      selectActiveRootPdcaTasks(pdcaTasks, (task) =>
        isTerminalProjectPdcaTask(task),
      )[0],
    [pdcaTasks],
  );

  /** 按钮禁用预览：只检查目标会话，不使用全局 isStreaming */
  const bindingPreview = useMemo(
    () =>
      selectedProjectId
        ? resolveProjectPdcaSession({
            projectId: selectedProjectId,
            currentSessionId,
            sessions: chatSessions,
            streamingSessionIds,
          })
        : null,
    [selectedProjectId, currentSessionId, chatSessions, streamingSessionIds],
  );

  const projectCompleted = project?.status === "completed";
  const streamingBlocked =
    bindingPreview?.kind === "denied" &&
    bindingPreview.reason === "session-streaming";

  const buildDefaultDescription = useCallback(() => {
    const card = findLatestTaskCard(
      useChatStore.getState().messages,
      usePlanTaskStore.getState().tasks,
    );
    const unfinished = (card?.tasks ?? []).filter((task) =>
      UNFINISHED_TASK_STATUSES.has(task.status),
    );
    const text = [
      card?.title?.trim() ?? "",
      unfinished
        .map((task) => task.name)
        .filter(Boolean)
        .join("；"),
    ]
      .filter(Boolean)
      .join("：");
    return text || project?.name || "";
  }, [project?.name]);

  const jumpToTask = useCallback(
    async (task: { taskId: string; sessionId?: string }) => {
      if (!selectedProjectId) return;
      if (
        task.sessionId &&
        task.sessionId !== useRootStore.getState().currentSessionId
      ) {
        const ensured = await ensureProjectSession({
          projectId: selectedProjectId,
          projectName: project?.name ?? "",
          targetSessionId: task.sessionId,
        });
        if (!ensured) {
          setGateError(t("projects.pdcaSessionUnavailable"));
          return;
        }
      }
      setSelectedPdcaTaskId(task.taskId);
    },
    [selectedProjectId, project?.name, t],
  );

  const handleStartClick = useCallback(async () => {
    if (!selectedProjectId) return;
    setGateError(null);

    // 1) 严格查询：失败 ⇒ fail-closed（不能当作“没有活跃编排”）
    const list = await pdcaService.listStrict(selectedProjectId);
    const gate = assessProjectPdcaGate({
      listOk: list.ok,
      tasks: list.ok ? list.items : [],
      isTerminal: (task) => isTerminalProjectPdcaTask(task),
    });
    if (gate.kind === "blocked_unknown") {
      setGateError(t("projects.pdcaUnknownState"));
      return;
    }
    if (gate.kind === "jump") {
      await jumpToTask(gate.task);
      return;
    }

    // 2) 会话绑定延后到用户确认描述时（需先知道是否选择独立会话）
    setStartDescription(buildDefaultDescription());
    setDedicatedSession(true);
    setStartError(null);
    setShowStartDialog(true);
  }, [selectedProjectId, jumpToTask, buildDefaultDescription, t]);

  const handleConfirmStart = useCallback(async () => {
    if (!selectedProjectId || startSubmitting) return;
    const description = startDescription.trim();
    if (!description) return;

    setStartSubmitting(true);
    setStartError(null);
    try {
      const chat = useChatStore.getState();
      const projectName = project?.name ?? "";
      let sessionId: string | null = null;

      if (dedicatedSession) {
        // 新建会话会 stopAndFlush 当前流 ⇒ 当前会话生成中时禁止切换
        const currentId = useRootStore.getState().currentSessionId;
        if (
          currentId &&
          (chat.streamControllers[currentId] || chat.pausedStreams[currentId])
        ) {
          setStartError(t("projects.pdcaStreamingBlocked"));
          return;
        }
        const snippet = toOrchestrationSessionTitleSnippet(description);
        const title = snippet
          ? t("projects.pdcaDedicatedTitle", { text: snippet })
          : t("projects.pdcaDedicatedTitleFallback");
        sessionId = await createProjectOrchestrationSession({
          projectId: selectedProjectId,
          projectName,
          title,
        });
      } else {
        const root = useRootStore.getState();
        const streaming = new Set([
          ...Object.keys(chat.streamControllers),
          ...Object.keys(chat.pausedStreams),
        ]);
        const resolution = resolveProjectPdcaSession({
          projectId: selectedProjectId,
          currentSessionId: root.currentSessionId,
          sessions: root.chatSessions,
          streamingSessionIds: streaming,
        });
        if (resolution.kind === "denied") {
          setStartError(
            resolution.reason === "session-streaming"
              ? t("projects.pdcaStreamingBlocked")
              : t("projects.pdcaSessionUnavailable"),
          );
          return;
        }
        if (resolution.kind === "use") {
          sessionId = resolution.sessionId;
        } else {
          sessionId = await ensureProjectSession({
            projectId: selectedProjectId,
            projectName,
            targetSessionId:
              resolution.kind === "switch" ? resolution.sessionId : undefined,
          });
        }
      }

      if (!sessionId) {
        setStartError(
          t(
            dedicatedSession
              ? "projects.pdcaSessionCreateFailed"
              : "projects.pdcaSessionUnavailable",
          ),
        );
        return;
      }

      const result = await pdcaService.start(description, sessionId, {
        projectId: selectedProjectId,
      });
      if (!result.ok) {
        setStartError(result.error || t("projects.pdcaStartFailed"));
        return;
      }
      setShowStartDialog(false);
      setSelectedPdcaTaskId(result.taskId);
      setReloadTick((n) => n + 1);
    } finally {
      setStartSubmitting(false);
    }
  }, [
    selectedProjectId,
    startSubmitting,
    startDescription,
    dedicatedSession,
    project?.name,
    t,
  ]);

  return (
    <aside className="w-72 border-l border-gray-200 dark:border-gray-700 flex flex-col flex-shrink-0 bg-white dark:bg-gray-900 max-xl:absolute max-xl:top-14 max-xl:bottom-0 max-xl:right-0 max-xl:z-30 max-xl:shadow-2xl">
      {/* Tab 栏 */}
      <div className="flex border-b border-gray-200 dark:border-gray-700 shrink-0">
        {[
          { id: "materials", labelKey: "projects.tabMaterials" },
          { id: "orchestration", labelKey: "projects.tabOrchestration" },
          { id: "deliverables", labelKey: "projects.tabDeliverables" },
          { id: "requirements", labelKey: "projects.tabRequirements" },
          { id: "discussion", labelKey: "projects.tabDiscussion" },
          { id: "files", labelKey: "projects.tabFiles" },
          { id: "worktrees", labelKey: "projects.tabWorktrees" },
        ].map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={`flex-1 px-2 py-2 text-xs font-medium transition-colors border-b-2 ${
              tab === item.id
                ? "border-blue-600 dark:border-blue-500 text-blue-600 dark:text-blue-500"
                : "border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>

      {/* Tab 内容 */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {tab === "materials" && (
          <div>
            {selectedProjectId ? (
              <ProjectMaterialsPanel
                projectId={selectedProjectId}
                refreshKey={refreshKey}
              />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}

        {tab === "orchestration" && (
          <div className="flex flex-col h-full">
            {/* P0-2：项目页启动编排入口（活跃时转为“查看”） */}
            <div className="shrink-0 space-y-1.5 border-b border-gray-200 px-3 py-2 dark:border-gray-700">
              <button
                type="button"
                onClick={() =>
                  void (activeRootTask
                    ? jumpToTask(activeRootTask)
                    : handleStartClick())
                }
                disabled={
                  !selectedProjectId ||
                  startSubmitting ||
                  (!activeRootTask && (projectCompleted || streamingBlocked))
                }
                title={
                  projectCompleted
                    ? t("projects.pdcaCompletedBlocked")
                    : streamingBlocked
                      ? t("projects.pdcaStreamingBlocked")
                      : undefined
                }
                className="w-full rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-gray-300 dark:disabled:bg-gray-700"
              >
                {activeRootTask
                  ? t("projects.pdcaViewRunning")
                  : t("projects.pdcaNew")}
              </button>
              {gateError && (
                <p className="text-[11px] text-red-600 dark:text-red-400">
                  {gateError}
                </p>
              )}
              {projectCompleted && activeRootTask && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  {t("projects.pdcaCompletedRunning")}
                </p>
              )}
            </div>
            <div className="flex-1 overflow-y-auto min-h-0">
              <PlansPanel projectId={selectedProjectId ?? undefined} />
            </div>
            {pdcaError && (
              <div className="border-t border-gray-200 dark:border-gray-700 px-3 py-2">
                <div className="rounded border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/20 px-2 py-1.5">
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {pdcaError}
                  </p>
                </div>
              </div>
            )}
            {pdcaTasks.length > 0 && (
              <div className="border-t border-gray-200 dark:border-gray-700">
                <div className="px-3 py-2 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                  {t("projects.pdcaTasks", { count: pdcaTotal })}
                </div>
                <OrchestrationLivePanel
                  projectId={selectedProjectId ?? undefined}
                />
                {activePdcaTasks.length > 0 && (
                  <div className="max-h-40 overflow-y-auto">
                    {activePdcaTasks.map((task) => (
                      <button
                        key={task.taskId}
                        onClick={() =>
                          setSelectedPdcaTaskId(
                            selectedPdcaTaskId === task.taskId
                              ? null
                              : task.taskId,
                          )
                        }
                        className={`w-full text-left px-3 py-2 text-xs border-b border-gray-100 dark:border-gray-800 transition-colors ${
                          selectedPdcaTaskId === task.taskId
                            ? "bg-blue-50 dark:bg-blue-900/20"
                            : "hover:bg-gray-50 dark:hover:bg-gray-800/50"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-gray-700 dark:text-gray-300 truncate flex-1">
                            {task.description || task.taskId.slice(0, 8)}
                          </span>
                          {task.progress && (
                            <span className="text-[9px] text-gray-400 flex-shrink-0">
                              {task.progress.percent}%
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-1 ml-0.5">
                          <PdcaPhaseStepper phase={task.phase} />
                          {PDCA_AWAIT_APPROVAL.has(task.phase) && (
                            <span className="text-[9px] text-amber-500 flex-shrink-0">
                              {t("projects.pdcaPendingApproval")}
                            </span>
                          )}
                          {task.source === "checkpoint" && (
                            <span className="text-[9px] text-gray-400 flex-shrink-0">
                              {t("projects.pdcaRestored")}
                            </span>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
                {historyPdcaTasks.length > 0 && (
                  <div className="border-t border-gray-100 dark:border-gray-800">
                    <div className="px-3 py-1.5 text-[10px] text-gray-400 dark:text-gray-500 uppercase tracking-wider">
                      {t("projects.pdcaHistory", {
                        count: historyPdcaTasks.length,
                      })}
                    </div>
                    {historyPdcaTasks.map((task) => (
                      <button
                        key={task.taskId}
                        onClick={() =>
                          setSelectedPdcaTaskId(
                            selectedPdcaTaskId === task.taskId
                              ? null
                              : task.taskId,
                          )
                        }
                        className={`w-full text-left px-3 py-1.5 text-xs border-b border-gray-100 dark:border-gray-800 transition-colors ${
                          selectedPdcaTaskId === task.taskId
                            ? "bg-blue-50 dark:bg-blue-900/20"
                            : "hover:bg-gray-50 dark:hover:bg-gray-800/50"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${PDCA_TERMINAL_DOT[task.phase] ?? PDCA_TERMINAL_DOT[task.status ?? ""] ?? "bg-gray-400"}`}
                          />
                          <span className="text-gray-500 dark:text-gray-400 truncate flex-1">
                            {task.description || task.taskId.slice(0, 8)}
                          </span>
                          <span
                            className={`text-[9px] flex-shrink-0 ${PDCA_TERMINAL_TEXT[task.phase] ?? PDCA_TERMINAL_TEXT[task.status ?? ""] ?? ""}`}
                          >
                            {t(
                              PROJECT_PDCA_TERMINAL_LABEL_KEY[task.phase] ??
                                PROJECT_PDCA_TERMINAL_LABEL_KEY[
                                  task.status ?? ""
                                ] ??
                                task.phase,
                            )}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
                {selectedPdcaTaskId && (
                  <div className="border-t border-gray-200 dark:border-gray-700 max-h-60 overflow-y-auto">
                    <PdcaPipeline taskId={selectedPdcaTaskId} />
                  </div>
                )}
              </div>
            )}
            {pdcaTasks.length === 0 && !pdcaError && selectedProjectId && (
              <div className="border-t border-gray-200 dark:border-gray-700 px-3 py-3 text-sm text-gray-400 space-y-1">
                <p>{t("projects.noPdcaTasks")}</p>
                <p className="text-xs">{t("projects.pdcaHint")}</p>
              </div>
            )}
          </div>
        )}

        {tab === "deliverables" && (
          <div>
            {selectedProjectId ? (
              <ProjectDeliverablesPanel
                projectId={selectedProjectId}
                refreshKey={refreshKey}
              />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}

        {tab === "requirements" && (
          <div>
            {selectedProjectId ? (
              <ProjectRequirementsPanel
                projectId={selectedProjectId}
                refreshKey={refreshKey}
              />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}

        {tab === "discussion" && (
          <div>
            {selectedProjectId ? (
              <ProjectHistoryPanel
                projectId={selectedProjectId}
                refreshKey={refreshKey}
              />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}

        {tab === "files" && (
          <div>
            {selectedProjectId ? (
              <ProjectWorkspaceFilesPanel
                sessionId={currentSessionId ?? null}
              />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}

        {tab === "worktrees" && (
          <div>
            {selectedProjectId ? (
              <ProjectWorktreesPanel projectId={selectedProjectId} />
            ) : (
              <div className="p-4 text-sm text-gray-400 text-center">
                {t("projects.selectProjectFirst")}
              </div>
            )}
          </div>
        )}
      </div>

      <ProjectPdcaStartDialog
        open={showStartDialog}
        value={startDescription}
        onChange={setStartDescription}
        submitting={startSubmitting}
        error={startError}
        dedicated={dedicatedSession}
        onDedicatedChange={setDedicatedSession}
        dedicatedDisabled={
          Boolean(currentSessionId) &&
          streamingSessionIds.has(currentSessionId ?? "")
        }
        onClose={() => {
          if (!startSubmitting) setShowStartDialog(false);
        }}
        onConfirm={() => void handleConfirmStart()}
      />
    </aside>
  );
}
