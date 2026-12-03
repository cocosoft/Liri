import { useTranslation } from "react-i18next";
import { useState, useEffect } from "react";
import { httpLegacy as http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import {
  pdcaService,
  type PdcaStageSummary,
  type PdcaStatus as PdcaServiceStatus,
  type Plan as PlanServicePlan,
  type PlanStep as PlanServiceStep,
} from "../../services/planService";

interface ReviewIssue {
  severity: string;
  description: string;
  suggestion?: string;
}

interface PlanReview {
  stepId: string;
  pass: boolean;
  score: number;
  issues: ReviewIssue[];
  summary: string;
}

/**
 * 阶段一 4.2-4：详情模型收敛——基础字段复用 planService 单一契约，
 * 仅扩展后端 /v1/pdca/:id 详情特有字段（reviewResult/decision/audit/currentStep）。
 */
type PlanStep = PlanServiceStep & {
  reviewResult?: PlanReview;
  decision?: string;
};

type Plan = Omit<PlanServicePlan, "steps"> & {
  steps: PlanStep[];
};

interface PdcaDetail extends PdcaServiceStatus {
  plan?: Plan;
  currentStep?: PlanStep;
  audit?: {
    completedSteps: number;
    failedSteps: number;
    totalSteps: number;
    totalDurationMs: number;
    totalRetries: number;
    summary: string;
  };
}

interface PdcaPipelineProps {
  taskId: string;
}

const PHASE_ICONS: Record<string, string> = {
  plan: "📋",
  execute: "🏗",
  review: "🔍",
  decide: "✅",
  completed: "🎉",
};

const PHASE_NAMES: Record<string, string> = {
  plan: "agent.plan",
  execute: "agent.execute",
  review: "agent.review",
  decide: "agent.decide",
  completed: "agent.completed",
};

const STATUS_COLOR: Record<string, string> = {
  pending: "bg-yellow-400",
  running: "bg-blue-400 animate-pulse",
  completed: "bg-green-400",
  failed: "bg-red-400",
  cancelled: "bg-gray-400",
};

const STATUS_TEXT: Record<string, string> = {
  pending: "agent.idle",
  running: "agent.running",
  completed: "agent.completed",
  failed: "agent.error",
  cancelled: "common.cancel",
};

const DECISION_TEXT: Record<string, string> = {
  approved: "agent.decisionApproved",
  retry: "agent.decisionRetry",
  skip: "agent.decisionSkip",
  escalate: "agent.decisionEscalate",
};

export default function PdcaPipeline({ taskId }: PdcaPipelineProps) {
  const [status, setStatus] = useState<PdcaDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [expandedStep, setExpandedStep] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const { t } = useTranslation();

  // 阶段一 4.2-4：状态读取收敛到 pdcaService.getStatus（与任务列表共用同一后端
  // 数据源与错误语义），不再裸调 /v1/pdca/:id 的第二份消费者。
  const load = async () => {
    setLoading(true);
    try {
      const detail = await pdcaService.getStatus(taskId);
      if (detail) {
        setStatus(detail as PdcaDetail);
        setNotFound(false);
      } else {
        // 无关联 PDCA 任务（404）或请求失败 → 停止轮询（与原 404 语义一致）
        setNotFound(true);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [taskId]);

  // 仅在状态非空且非 404 时启动轮询
  useEffect(() => {
    if (notFound || !status) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [notFound, status, taskId]);

  const handleReview = async (stepId: string) => {
    setActionLoading(stepId);
    try {
      await http.post(`/v1/pdca/${taskId}/step/${stepId}/review`);
      load();
    } catch (e) {
      handleClientError(e, {
        module: "components:agent:PdcaPipeline",
        action: "handleReview",
      });
    } finally {
      setActionLoading(null);
    }
  };

  const handleDecide = async (stepId: string, decision: string) => {
    setActionLoading(stepId);
    try {
      await http.post(`/v1/pdca/${taskId}/step/${stepId}/decide`, { decision });
      load();
    } catch (e) {
      handleClientError(e, {
        module: "components:agent:PdcaPipeline",
        action: "handleDecide",
      });
    } finally {
      setActionLoading(null);
    }
  };

  if (loading && !status) {
    return (
      <div className="flex items-center justify-center py-6">
        <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!status) {
    return (
      <div className="space-y-3">
        <div className="text-center py-4">
          <p className="text-xs text-gray-400">{t("agent.noAgents")}</p>
          <button
            onClick={load}
            className="mt-2 text-xs text-blue-600 hover:text-blue-800"
          >
            {t("common.refresh")}
          </button>
        </div>
      </div>
    );
  }

  /**
   * P2-F（2026-11-24，真机 `pdca_mwupjxor`）：阶段链任务没有 `plan.steps`，
   * 进度在 `stages[]` 里。原实现直接落到「无步骤快照」空态 ⇒ 抽屉（唯一详情来源）
   * 对阶段链等于没有详情。现按 stages 渲染阶段列表与审批门标记。
   */
  if (!status.plan) {
    const stages = status.stages ?? [];
    if (stages.length > 0) {
      return (
        <StageChainView
          stages={stages}
          currentStage={status.currentStage}
          onRefresh={load}
        />
      );
    }
    return (
      <div className="space-y-3">
        <div className="text-center py-4">
          <p className="text-xs text-gray-400">
            {status.source === "checkpoint"
              ? t("agent.noStepSnapshot")
              : t("agent.noAgents")}
          </p>
          <button
            onClick={load}
            className="mt-2 text-xs text-blue-600 hover:text-blue-800"
          >
            {t("common.refresh")}
          </button>
        </div>
      </div>
    );
  }

  const { plan, progress, phase, audit } = status;

  // 2026-12-03（Agent 治理 P2-3）：按生命周期事件统计各角色出现次数
  const roleUsage: Record<string, number> = {};
  for (const event of status.lifecycle ?? []) {
    if (!event.roleId) continue;
    roleUsage[event.roleId] = (roleUsage[event.roleId] ?? 0) + 1;
  }

  return (
    <div className="space-y-3 max-h-[400px] overflow-y-auto">
      {/* Phase 指示器 */}
      <div className="flex items-center gap-1.5">
        {(["plan", "execute", "review", "decide", "completed"] as const).map(
          (p) => (
            <div
              key={p}
              className={`flex-1 flex flex-col items-center ${
                phase === p ? "opacity-100" : "opacity-40"
              }`}
            >
              <span className="text-sm">{PHASE_ICONS[p]}</span>
              <span className="text-[9px] text-gray-500 dark:text-gray-400 mt-0.5">
                {PHASE_NAMES[p].split(" ")[0]}
              </span>
              {phase === p && (
                <div className="w-full h-0.5 bg-blue-500 mt-1 rounded" />
              )}
            </div>
          ),
        )}
      </div>

      {/* 2026-12-03（Agent 治理 P2-3）：当前阶段角色归因 + 历史角色使用 */}
      {status.roleId && (
        <div className="flex items-center gap-1 text-[10px] text-gray-500 dark:text-gray-400">
          <span>{t("agent.currentRole")}:</span>
          <span className="font-mono">{status.roleId}</span>
        </div>
      )}
      {Object.keys(roleUsage).length > 0 && (
        <div className="flex items-center gap-1 flex-wrap text-[10px] text-gray-500 dark:text-gray-400">
          <span>{t("agent.roleUsage")}:</span>
          {Object.entries(roleUsage).map(([roleId, count]) => (
            <span
              key={roleId}
              className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800"
            >
              {roleId} ×{count}
            </span>
          ))}
        </div>
      )}

      {/* 2026-11-09（Q2）：任务**实际生效**的 cwd —— 后端取执行侧 `isolation.workspace`；
          重启后的检查点回退读模型没有该字段（不显示比显示错的强）。 */}
      {status.workspace && (
        <div className="flex items-center gap-1 min-w-0 text-[10px] text-gray-400">
          <span className="shrink-0">{t("agent.workspace")}:</span>
          <span className="truncate font-mono" title={status.workspace}>
            {status.workspace}
          </span>
        </div>
      )}

      {/* 总体进度 */}
      {progress && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs text-gray-500">
              {t("agent.overallProgress")}
            </span>
            <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
              {progress.percent}%
            </span>
          </div>
          <div className="w-full h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
            <div
              className="h-full bg-blue-500 rounded-full transition-all duration-300"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
          <div className="flex justify-between mt-1 text-[10px] text-gray-400">
            <span>✅ {progress.completed}</span>
            <span>🔄 {progress.running}</span>
            <span>⏳ {progress.pending}</span>
            <span>❌ {progress.failed}</span>
          </div>
        </div>
      )}

      {/* 步骤列表 */}
      <div>
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5 block">
          {t("agent.stepsCount", { count: plan.steps.length })}
        </span>
        <div className="space-y-1.5">
          {plan.steps.map((step, si) => (
            <div
              key={step.id}
              className="border border-gray-200 dark:border-gray-700 rounded"
            >
              {/* Step Header */}
              <button
                onClick={() =>
                  setExpandedStep(expandedStep === step.id ? null : step.id)
                }
                className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-gray-50 dark:hover:bg-gray-700/50"
              >
                <span className="w-4 h-4 flex items-center justify-center rounded-full border border-gray-300 dark:border-gray-600 text-[9px] text-gray-500 shrink-0">
                  {step.retryCount > 0 ? `R${step.retryCount}` : si + 1}
                </span>
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_COLOR[step.status] || "bg-gray-300"}`}
                />
                <span className="text-xs text-gray-700 dark:text-gray-300 truncate flex-1 text-left">
                  {step.description}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {step.reviewResult && (
                    <span
                      className={`text-[9px] font-medium ${
                        step.reviewResult.pass
                          ? "text-green-600"
                          : "text-red-500"
                      }`}
                    >
                      {step.reviewResult.score}
                    </span>
                  )}
                  {step.decision && (
                    <span className="text-[9px] text-gray-500">
                      {DECISION_TEXT[step.decision]
                        ? t(DECISION_TEXT[step.decision])
                        : step.decision}
                    </span>
                  )}
                </div>
              </button>

              {/* Expanded Detail */}
              {expandedStep === step.id && (
                <div className="px-3 pb-2 space-y-1.5 border-t border-gray-100 dark:border-gray-700">
                  <div className="flex items-center gap-4 text-[10px] text-gray-400 pt-1.5">
                    <span>
                      {t("agent.status")}:{" "}
                      {t(STATUS_TEXT[step.status] || step.status)}
                    </span>
                    <span>
                      {t("agent.retryInline", {
                        count: step.retryCount,
                        max: step.maxRetries,
                      })}
                    </span>
                  </div>

                  {step.acceptanceCriteria && (
                    <div className="text-[10px] text-gray-500 bg-gray-50 dark:bg-gray-700/30 p-1.5 rounded">
                      <span className="font-medium">
                        {t("agent.acceptanceCriteria")}
                      </span>{" "}
                      {step.acceptanceCriteria}
                    </div>
                  )}

                  {step.reviewResult && (
                    <div
                      className={`text-[10px] p-1.5 rounded ${
                        step.reviewResult.pass
                          ? "bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300"
                          : "bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300"
                      }`}
                    >
                      <div className="font-medium">
                        {step.reviewResult.pass
                          ? t("agent.reviewPassed")
                          : t("agent.reviewFailed")}{" "}
                        ({step.reviewResult.score}
                        {t("agent.scoreSuffix")}
                      </div>
                      {step.reviewResult.summary && (
                        <div className="mt-0.5">
                          {step.reviewResult.summary}
                        </div>
                      )}
                      {step.reviewResult.issues.map((issue, i) => (
                        <div key={i} className="mt-0.5 flex items-start gap-1">
                          <span
                            className={`shrink-0 mt-0.5 w-1 h-1 rounded-full ${
                              issue.severity === "critical"
                                ? "bg-red-500"
                                : issue.severity === "major"
                                  ? "bg-orange-500"
                                  : "bg-yellow-400"
                            }`}
                          />
                          <span>{issue.description}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {step.error && (
                    <div className="text-[10px] text-red-500 bg-red-50 dark:bg-red-900/20 p-1.5 rounded">
                      {step.error}
                    </div>
                  )}

                  {/* Actions */}
                  <div className="flex gap-1 pt-1">
                    {step.status === "completed" && !step.reviewResult && (
                      <button
                        onClick={() => handleReview(step.id)}
                        disabled={actionLoading === step.id}
                        className="text-[10px] px-2 py-0.5 bg-purple-600 hover:bg-purple-700 text-white rounded"
                      >
                        {actionLoading === step.id
                          ? "..."
                          : t("agent.reviewAction")}
                      </button>
                    )}
                    {step.reviewResult && !step.decision && (
                      <>
                        <button
                          onClick={() => handleDecide(step.id, "approved")}
                          className="text-[10px] px-2 py-0.5 bg-green-600 hover:bg-green-700 text-white rounded"
                        >
                          {t("common.save")}
                        </button>
                        <button
                          onClick={() => handleDecide(step.id, "retry")}
                          disabled={step.retryCount >= step.maxRetries}
                          className="text-[10px] px-2 py-0.5 bg-blue-600 hover:bg-blue-700 text-white rounded disabled:opacity-50"
                        >
                          {t("common.retry")}
                        </button>
                        <button
                          onClick={() => handleDecide(step.id, "skip")}
                          className="text-[10px] px-2 py-0.5 bg-gray-600 hover:bg-gray-700 text-white rounded"
                        >
                          {t("common.close")}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* 审计报告摘要 */}
      {audit && (
        <div className="border-t border-gray-100 dark:border-gray-700 pt-2">
          <span className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 block">
            {t("agent.auditReport")}
          </span>
          <div className="text-[10px] text-gray-500 space-y-0.5 bg-gray-50 dark:bg-gray-700/30 p-1.5 rounded">
            <div>
              {t("agent.stepsCompleted", {
                done: audit.completedSteps,
                total: audit.totalSteps,
              })}
            </div>
            {audit.failedSteps > 0 && (
              <div className="text-red-500">
                {t("agent.stepsFailed", { n: audit.failedSteps })}
              </div>
            )}
            <div>
              {t("agent.totalDuration", {
                seconds: (audit.totalDurationMs / 1000).toFixed(1),
              })}
            </div>
            {audit.totalRetries > 0 && (
              <div>{t("agent.totalRetries", { n: audit.totalRetries })}</div>
            )}
            <div className="text-gray-600 dark:text-gray-300">
              {audit.summary}
            </div>
          </div>
        </div>
      )}

      {/* 刷新 */}
      <button
        onClick={load}
        className="w-full text-xs text-blue-600 hover:text-blue-800 dark:text-blue-400 py-0.5"
      >
        {t("common.refresh")}
      </button>
    </div>
  );
}

/**
 * 阶段链视图（P2-F，2026-11-24）。
 *
 * 阶段链（`StageOrchestrator`）没有顶层 `plan.steps`，进度在 `stages[]`
 * （`id` / `status` / `approvalInboxId`）。这里**只读原样渲染**：
 * 阶段名用其 id（不做硬编码中文映射 —— 阶段集合是配置驱动的，CS02），
 * 状态词复用 `STATUS_TEXT`；`currentStage` 高亮；有审批门卡标「待审批」。
 */
function StageChainView({
  stages,
  currentStage,
  onRefresh,
}: {
  stages: PdcaStageSummary[];
  currentStage?: string;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
          {t("agent.stageChain")}
        </span>
        <span className="text-[10px] text-gray-400">
          {t("agent.stagesCount", { count: stages.length })}
        </span>
      </div>
      <div className="space-y-1.5">
        {stages.map((stage, i) => (
          <div
            key={stage.id}
            className={`flex items-center gap-2 px-2.5 py-1.5 border rounded ${
              stage.id === currentStage
                ? "border-blue-300 dark:border-blue-700 bg-blue-50/50 dark:bg-blue-900/20"
                : "border-gray-200 dark:border-gray-700"
            }`}
          >
            <span className="w-4 h-4 flex items-center justify-center rounded-full border border-gray-300 dark:border-gray-600 text-[9px] text-gray-500 shrink-0">
              {i + 1}
            </span>
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                STATUS_COLOR[stage.status] || "bg-gray-300"
              }`}
            />
            <span className="flex-1 min-w-0 truncate text-xs text-gray-700 dark:text-gray-300 font-mono">
              {stage.id}
            </span>
            {stage.approvalInboxId && (
              <span className="shrink-0 text-[9px] px-1 py-0.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                {t("agent.stageAwaitingApproval")}
              </span>
            )}
            <span className="shrink-0 text-[10px] text-gray-500 dark:text-gray-400">
              {STATUS_TEXT[stage.status]
                ? t(STATUS_TEXT[stage.status])
                : stage.status}
            </span>
          </div>
        ))}
      </div>
      <button
        onClick={onRefresh}
        className="w-full text-xs text-blue-600 hover:text-blue-800 dark:text-blue-400 py-0.5"
      >
        {t("common.refresh")}
      </button>
    </div>
  );
}
