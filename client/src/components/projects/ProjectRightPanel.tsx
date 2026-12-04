/**
 * 项目右栏：资料 / 编排 / 成果 / 讨论四个 Tab，以及 PDCA 任务轮询。
 *
 * P2-1：从 ProjectsPage 抽出，Tab 与 PDCA 状态由本组件自持；页面只控制显隐。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectMaterialsPanel } from "@/components/project/ProjectMaterialsPanel";
import { ProjectDeliverablesPanel } from "@/components/project/ProjectDeliverablesPanel";
import { ProjectHistoryPanel } from "@/components/project/ProjectHistoryPanel";
import PlansPanel from "@/components/views/PlansPanel";
import PdcaPipeline from "@/components/Agent/PdcaPipeline";
import OrchestrationLivePanel from "@/components/Agent/OrchestrationLivePanel";
import { useOrchestrationStore } from "@/stores/orchestrationStore";
import { pdcaService } from "@/services/planService";
import type { PdcaStatus } from "@/services/planService";
import { handleClientError } from "@/utils/handleError";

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

/** 终态集合（与后端 PDCA_TERMINAL_PHASES 口径一致，phase 判定，禁止字符串前缀判断） */
const PDCA_TERMINAL_LABEL_KEY: Record<string, string> = {
  completed: "projects.pdcaTerminalCompleted",
  abort: "projects.pdcaTerminalAbort",
  failed: "projects.pdcaTerminalFailed",
};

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
              .filter(
                (task) => task.taskId && !PDCA_TERMINAL_LABEL_KEY[task.phase],
              )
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
  }, [selectedProjectId, tab, t]);

  /** 活跃（非终态）与历史（终态 phase）分区；终态判断用常量表，禁止字符串前缀判断 */
  const { activePdcaTasks, historyPdcaTasks } = useMemo(() => {
    const active = pdcaTasks.filter(
      (task) => !PDCA_TERMINAL_LABEL_KEY[task.phase],
    );
    const history = pdcaTasks.filter(
      (task) => PDCA_TERMINAL_LABEL_KEY[task.phase],
    );
    return { activePdcaTasks: active, historyPdcaTasks: history };
  }, [pdcaTasks]);

  return (
    <aside className="w-72 border-l border-gray-200 dark:border-gray-700 flex flex-col flex-shrink-0 bg-white dark:bg-gray-900 max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:z-30 max-xl:shadow-2xl">
      {/* Tab 栏 */}
      <div className="flex border-b border-gray-200 dark:border-gray-700 shrink-0">
        {[
          { id: "materials", labelKey: "projects.tabMaterials" },
          { id: "orchestration", labelKey: "projects.tabOrchestration" },
          { id: "deliverables", labelKey: "projects.tabDeliverables" },
          { id: "discussion", labelKey: "projects.tabDiscussion" },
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
                            className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${PDCA_TERMINAL_DOT[task.phase] ?? "bg-gray-400"}`}
                          />
                          <span className="text-gray-500 dark:text-gray-400 truncate flex-1">
                            {task.description || task.taskId.slice(0, 8)}
                          </span>
                          <span
                            className={`text-[9px] flex-shrink-0 ${PDCA_TERMINAL_TEXT[task.phase] ?? ""}`}
                          >
                            {PDCA_TERMINAL_LABEL_KEY[task.phase]
                              ? t(PDCA_TERMINAL_LABEL_KEY[task.phase])
                              : task.phase}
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
      </div>
    </aside>
  );
}
