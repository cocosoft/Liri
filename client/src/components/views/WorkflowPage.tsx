/**
 * WorkflowPage — 工作流模板管理与运行历史（Phase 1 Task 1-4）
 *
 * 功能：模板列表 / 新建 / 编辑（步骤 JSON、策略、并发）/ 校验 / 删除（乐观并发 409 提示）/
 * 立即运行（runtime params）/ 最近运行列表（GET /v1/workflows/runs）。
 * 真实后端数据（CS04：无 mock），失败如实显示（CS06）。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { workspaceService } from "../../services/workspaceService";
import { useRootStore } from "../../stores/root-store";

interface WorkflowStepRow {
  id: string;
  name: string;
  description?: string;
  type?: string;
  tool?: string;
  kind?: "tool" | "agent" | "team_task";
  dependsOn?: string[];
  params?: Record<string, unknown>;
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs?: number };
  when?: { ref: string; op: string; value?: unknown };
  forEach?: { ref: string; concurrency?: number };
  onError?: "fail" | "continue";
}

interface WorkflowTemplateRow {
  id: string;
  name: string;
  description: string;
  category: string;
  steps: WorkflowStepRow[];
  author: string;
  isPublic: boolean;
  usageCount: number;
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
  tags?: string[];
  policy?: { allowSideEffects?: "none" | "local" | "external" };
  maxConcurrency?: number;
}

interface WorkflowRunStepRow {
  stepId: string;
  tool: string;
  description?: string;
  outcome: "completed" | "failed" | "cancelled" | "skipped";
  durationMs?: number;
  attempts?: number;
  synthesized?: boolean;
  error?: string;
}

interface WorkflowRunRootCauseRow {
  nodeId: string;
  score: number;
  distance: number;
  pathEvidenceRefs: string[];
}

interface WorkflowRunRow {
  runId: string;
  sessionId: string;
  workflow: string;
  providerId: string;
  startedAt: number;
  durationMs?: number;
  stopReason: "completed" | "cancelled" | "error" | "running";
  completedSteps: number;
  failedStep?: string;
  error?: string;
  steps?: WorkflowRunStepRow[];
  rootCauseCandidates?: WorkflowRunRootCauseRow[];
}

const POLICY_OPTIONS = ["none", "local", "external"] as const;
const RUN_STATUS_OPTIONS = ["completed", "cancelled", "error", "running"] as const;
const RUNS_PAGE_SIZE = 20;

function isExecutable(template: WorkflowTemplateRow): boolean {
  return (
    template.steps.length > 0 &&
    template.steps.every(
      (step) =>
        step.kind === "agent" ||
        step.kind === "team_task" ||
        (typeof step.tool === "string" && step.tool.trim().length > 0),
    )
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export default function WorkflowPage() {
  const { t } = useTranslation();
  const currentSessionId = useRootStore((s) => s.currentSessionId);
  const [templates, setTemplates] = useState<WorkflowTemplateRow[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingUpdatedAt, setEditingUpdatedAt] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("custom");
  const [stepsText, setStepsText] = useState("[]");
  const [policy, setPolicy] = useState<(typeof POLICY_OPTIONS)[number]>("none");
  const [maxConcurrency, setMaxConcurrency] = useState("");
  const [runParamsText, setRunParamsText] = useState("{}");
  const [runResult, setRunResult] = useState<string | null>(null);

  const [filterWorkflow, setFilterWorkflow] = useState("");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [runsOffset, setRunsOffset] = useState(0);
  const [runsTotal, setRunsTotal] = useState(0);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const query: {
        workflow?: string;
        status?: string;
        limit: number;
        offset: number;
      } = { limit: RUNS_PAGE_SIZE, offset: runsOffset };
      const workflow = filterWorkflow.trim();
      if (workflow) query.workflow = workflow;
      if (filterStatus !== "all") query.status = filterStatus;
      const [tpl, runResp] = await Promise.all([
        workspaceService.getWorkflowTemplates(),
        workspaceService.getWorkflowRuns(query),
      ]);
      setTemplates(tpl as WorkflowTemplateRow[]);
      const parsed = runResp as { runs?: WorkflowRunRow[]; total?: number };
      const list = Array.isArray(parsed?.runs) ? parsed.runs : [];
      setRuns(list);
      setRunsTotal(typeof parsed?.total === "number" ? parsed.total : list.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [filterWorkflow, filterStatus, runsOffset]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const selectTemplate = useCallback((tpl: WorkflowTemplateRow) => {
    setEditingId(tpl.id);
    setEditingUpdatedAt(tpl.updatedAt);
    setName(tpl.name);
    setDescription(tpl.description ?? "");
    setCategory(tpl.category ?? "custom");
    setStepsText(JSON.stringify(tpl.steps ?? [], null, 2));
    setPolicy(tpl.policy?.allowSideEffects ?? "none");
    setMaxConcurrency(
      tpl.maxConcurrency !== undefined ? String(tpl.maxConcurrency) : "",
    );
    setNotice(null);
    setError(null);
    setRunResult(null);
  }, []);

  const resetForm = useCallback(() => {
    setEditingId(null);
    setEditingUpdatedAt(null);
    setName("");
    setDescription("");
    setCategory("custom");
    setStepsText("[]");
    setPolicy("none");
    setMaxConcurrency("");
    setNotice(null);
    setError(null);
    setRunResult(null);
  }, []);

  const parseSteps = (): WorkflowStepRow[] | null => {
    try {
      const parsed: unknown = JSON.parse(stepsText || "[]");
      if (!Array.isArray(parsed)) {
        setError(t("chat.workflowStepsMustBeArray"));
        return null;
      }
      return parsed as WorkflowStepRow[];
    } catch {
      setError(t("chat.workflowInvalidJson"));
      return null;
    }
  };

  const buildPayload = (steps: WorkflowStepRow[]): Record<string, unknown> => ({
    name,
    description,
    category,
    steps,
    policy: { allowSideEffects: policy },
    ...(maxConcurrency.trim() !== ""
      ? { maxConcurrency: Number(maxConcurrency) }
      : {}),
  });

  const handleValidate = async () => {
    const steps = parseSteps();
    if (!steps) return;
    setError(null);
    setNotice(null);
    try {
      const res = await workspaceService.validateWorkflowTemplate(
        buildPayload(steps),
      );
      if (res.valid) {
        setNotice(t("chat.workflowValid"));
      } else {
        setError(res.errors.join("; "));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    const steps = parseSteps();
    if (!steps) return;
    if (!name.trim()) {
      setError(t("chat.workflowNameRequired"));
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const isBuiltin = editingId?.startsWith("builtin:") === true;
      if (isBuiltin) {
        setError(t("chat.workflowBuiltinReadonly"));
        return;
      }
      const payload = buildPayload(steps);
      if (editingId) {
        await workspaceService.updateWorkflowTemplate(editingId, {
          ...payload,
          ...(editingUpdatedAt ? { expectedUpdatedAt: editingUpdatedAt } : {}),
        });
        setNotice(t("chat.workflowSaved"));
      } else {
        await workspaceService.createWorkflowTemplate(payload);
        setNotice(t("chat.workflowCreated"));
      }
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        msg.includes("409") || msg.includes("conflict")
          ? t("chat.workflowConflict")
          : msg,
      );
    }
  };

  const handleDelete = async () => {
    if (!editingId) return;
    if (!window.confirm(t("chat.workflowDeleteConfirm", { name }))) return;
    setError(null);
    try {
      await workspaceService.deleteWorkflowTemplate(editingId);
      resetForm();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const parseRunParams = (): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(runParamsText || "{}");
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        setError(t("chat.workflowParamsMustBeObject"));
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch {
      setError(t("chat.workflowInvalidJson"));
      return null;
    }
  };

  const handleRun = async () => {
    if (!editingId) return;
    const params = parseRunParams();
    if (!params) return;
    setError(null);
    setNotice(null);
    setRunResult(null);
    try {
      const res = currentSessionId
        ? await workspaceService.runWorkflowTemplate(
            editingId,
            params,
            currentSessionId,
          )
        : await workspaceService.runWorkflowTemplate(editingId, params);
      setRunResult(JSON.stringify(res, null, 2));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refresh();
    }
  };

  /**
   * 重跑（Phase 3 Task 3-1）：总是新建 run，不改写旧运行记录。
   * 不做断点续跑（见 `.trae/specs/workflow-engine-seam.md` §6 恢复边界）。
   */
  const handleRerun = async (run: WorkflowRunRow) => {
    const prefix = "template:";
    if (!run.workflow.startsWith(prefix)) {
      setError(t("chat.workflowRerunUnsupported"));
      return;
    }
    const templateId = run.workflow.slice(prefix.length);
    const tpl = templates.find((item) => item.id === templateId);
    if (!tpl) {
      setError(t("chat.workflowRerunTemplateMissing"));
      return;
    }
    if (!isExecutable(tpl)) {
      setError(t("chat.workflowNotExecutable"));
      return;
    }
    let params: Record<string, unknown> = {};
    if (editingId === templateId) {
      const parsed = parseRunParams();
      if (!parsed) return;
      params = parsed;
    }
    setError(null);
    setNotice(null);
    setRunResult(null);
    try {
      const res = currentSessionId
        ? await workspaceService.runWorkflowTemplate(
            templateId,
            params,
            currentSessionId,
          )
        : await workspaceService.runWorkflowTemplate(templateId, params);
      setRunResult(JSON.stringify(res, null, 2));
      setNotice(t("chat.workflowRerunDone"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refresh();
    }
  };

  const current = templates.find((tpl) => tpl.id === editingId);
  const isBuiltin = editingId?.startsWith("builtin:") === true;

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {t("chat.workflowPageTitle")}
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {t("chat.workflowPageSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => void refresh()}
            className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t("chat.workflowRefresh")}
          </button>
          <button
            onClick={resetForm}
            className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-700"
          >
            {t("chat.workflowNew")}
          </button>
        </div>
      </div>

      {(loading || error || notice) && (
        <div className="space-y-1">
          {loading && (
            <p className="text-sm text-gray-500">{t("chat.workflowLoading")}</p>
          )}
          {error && (
            <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
          )}
          {notice && (
            <p className="text-sm text-green-600 dark:text-green-400">
              {notice}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-1 space-y-2">
          <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">
            {t("chat.workflowTemplates")}
          </h2>
          {templates.length === 0 ? (
            <p className="text-sm text-gray-500">
              {t("chat.workflowNoTemplates")}
            </p>
          ) : (
            <ul className="space-y-1">
              {templates.map((tpl) => {
                const executable = isExecutable(tpl);
                return (
                  <li key={tpl.id}>
                    <button
                      onClick={() => selectTemplate(tpl)}
                      className={`w-full text-left px-3 py-2 rounded border text-sm ${
                        editingId === tpl.id
                          ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                          : "border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium truncate">{tpl.name}</span>
                        <span
                          className={`text-xs ${
                            executable ? "text-green-600" : "text-gray-400"
                          }`}
                        >
                          {executable
                            ? t("chat.workflowExecutable")
                            : t("chat.workflowNotExecutable")}
                        </span>
                      </div>
                      <div className="text-xs text-gray-500 mt-0.5 truncate">
                        {tpl.id} · {tpl.category}
                        {tpl.lastRunAt
                          ? ` · ${t("chat.workflowLastRun")} ${new Date(tpl.lastRunAt).toLocaleString()}`
                          : ""}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="lg:col-span-2 space-y-4">
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">
                {editingId
                  ? t("chat.workflowEditTemplate")
                  : t("chat.workflowNewTemplate")}
              </h2>
              {isBuiltin && (
                <span className="text-xs text-gray-500">
                  {t("chat.workflowBuiltinReadonly")}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="text-xs text-gray-600 dark:text-gray-400">
                {t("chat.workflowName")}
                <input
                  value={name}
                  disabled={isBuiltin}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                />
              </label>
              <label className="text-xs text-gray-600 dark:text-gray-400">
                {t("chat.workflowCategory")}
                <input
                  value={category}
                  disabled={isBuiltin}
                  onChange={(e) => setCategory(e.target.value)}
                  className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                />
              </label>
              <label className="text-xs text-gray-600 dark:text-gray-400 md:col-span-2">
                {t("chat.workflowDescription")}
                <input
                  value={description}
                  disabled={isBuiltin}
                  onChange={(e) => setDescription(e.target.value)}
                  className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                />
              </label>
              <label className="text-xs text-gray-600 dark:text-gray-400">
                {t("chat.workflowPolicy")}
                <select
                  value={policy}
                  disabled={isBuiltin}
                  onChange={(e) =>
                    setPolicy(e.target.value as (typeof POLICY_OPTIONS)[number])
                  }
                  className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                >
                  {POLICY_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {t(`chat.workflowPolicy_${option}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-gray-600 dark:text-gray-400">
                {t("chat.workflowMaxConcurrency")}
                <input
                  value={maxConcurrency}
                  disabled={isBuiltin}
                  onChange={(e) => setMaxConcurrency(e.target.value)}
                  className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                />
              </label>
            </div>

            <label className="block text-xs text-gray-600 dark:text-gray-400">
              {t("chat.workflowStepsJson")}
              <textarea
                value={stepsText}
                disabled={isBuiltin}
                onChange={(e) => setStepsText(e.target.value)}
                rows={9}
                className="mt-1 w-full px-2 py-1.5 text-xs font-mono rounded border border-gray-300 dark:border-gray-600 bg-transparent"
              />
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => void handleValidate()}
                disabled={isBuiltin}
                className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-40"
              >
                {t("chat.workflowValidate")}
              </button>
              <button
                onClick={() => void handleSave()}
                disabled={isBuiltin}
                className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40"
              >
                {t("chat.workflowSave")}
              </button>
              {editingId && !isBuiltin && (
                <button
                  onClick={() => void handleDelete()}
                  className="px-3 py-1.5 text-sm rounded border border-red-300 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20"
                >
                  {t("chat.workflowDelete")}
                </button>
              )}
            </div>

            {current && (
              <div className="border-t border-gray-200 dark:border-gray-700 pt-3 space-y-2">
                <label className="block text-xs text-gray-600 dark:text-gray-400">
                  {t("chat.workflowRunParams")}
                  <textarea
                    value={runParamsText}
                    onChange={(e) => setRunParamsText(e.target.value)}
                    rows={3}
                    className="mt-1 w-full px-2 py-1.5 text-xs font-mono rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                  />
                </label>
                <button
                  onClick={() => void handleRun()}
                  disabled={!isExecutable(current)}
                  className="px-3 py-1.5 text-sm rounded bg-green-600 text-white hover:bg-green-700 disabled:opacity-40"
                >
                  {t("chat.workflowRun")}
                </button>
                {runResult && (
                  <pre className="text-xs font-mono bg-gray-100 dark:bg-gray-800 rounded p-2 overflow-x-auto max-h-48">
                    {runResult}
                  </pre>
                )}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-2">
            <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("chat.workflowRuns")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label={t("chat.workflowFilterWorkflow")}
                placeholder={t("chat.workflowFilterWorkflow")}
                value={filterWorkflow}
                onChange={(e) => {
                  setFilterWorkflow(e.target.value);
                  setRunsOffset(0);
                }}
                className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-transparent"
              />
              <select
                aria-label={t("chat.workflowFilterStatus")}
                value={filterStatus}
                onChange={(e) => {
                  setFilterStatus(e.target.value);
                  setRunsOffset(0);
                }}
                className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-transparent"
              >
                <option value="all">{t("chat.workflowFilterAll")}</option>
                {RUN_STATUS_OPTIONS.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>
              <span className="text-xs text-gray-500">
                {t("chat.workflowRunsTotal", { total: runsTotal })}
              </span>
            </div>
            {runs.length === 0 ? (
              <p className="text-sm text-gray-500">
                {t("chat.workflowNoRuns")}
              </p>
            ) : (
              <ul className="space-y-1">
                {runs.map((run) => (
                  <li
                    key={`${run.sessionId}:${run.runId}`}
                    className="text-xs py-1.5 border-b border-gray-100 dark:border-gray-800 last:border-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono truncate">{run.workflow}</span>
                      <span className="text-gray-500 shrink-0">
                        {run.stopReason}
                      </span>
                      {run.durationMs !== undefined && (
                        <span className="text-gray-500 font-mono shrink-0">
                          {formatDuration(run.durationMs)}
                        </span>
                      )}
                      <span className="text-gray-400 font-mono shrink-0">
                        {new Date(run.startedAt).toLocaleString()}
                      </span>
                      <button
                        onClick={() => void handleRerun(run)}
                        className="px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 shrink-0"
                      >
                        {t("chat.workflowRerun")}
                      </button>
                    </div>
                    <details className="mt-1">
                      <summary className="text-gray-500 cursor-pointer">
                        {t("chat.workflowRunDetails")}
                      </summary>
                      <div className="mt-1 text-gray-500 space-y-0.5 font-mono">
                        <div>runId: {run.runId}</div>
                        <div>sessionId: {run.sessionId}</div>
                        <div>
                          {t("chat.workflowRunCompleted")}: {run.completedSteps}
                        </div>
                        {run.failedStep && (
                          <div>failedStep: {run.failedStep}</div>
                        )}
                        {run.error && (
                          <div className="text-red-600 dark:text-red-400">
                            error: {run.error}
                          </div>
                        )}
                        {run.steps && run.steps.length > 0 && (
                          <div className="mt-1">
                            <div>{t("chat.workflowRunSteps")}:</div>
                            {run.steps.map((step) => (
                              <div key={step.stepId} className="pl-2">
                                <span>{step.stepId}</span> ({step.tool}) ·{" "}
                                {step.outcome}
                                {step.durationMs !== undefined
                                  ? ` · ${formatDuration(step.durationMs)}`
                                  : ""}
                                {step.attempts !== undefined &&
                                step.attempts > 1
                                  ? ` · ${t("chat.workflowRunAttempts")} ${step.attempts}`
                                  : ""}
                                {step.synthesized
                                  ? ` · ${t("chat.workflowForcedSettle")}`
                                  : ""}
                                {step.error && (
                                  <span className="text-red-600 dark:text-red-400">
                                    {" "}
                                    — {step.error}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {run.rootCauseCandidates &&
                          run.rootCauseCandidates.length > 0 && (
                            <div className="mt-1">
                              <div>{t("chat.workflowRootCause")}:</div>
                              {run.rootCauseCandidates.map((candidate) => (
                                <div
                                  key={candidate.nodeId}
                                  className="pl-2"
                                >
                                  {candidate.nodeId} (distance{" "}
                                  {candidate.distance}, score{" "}
                                  {candidate.score})
                                </div>
                              ))}
                            </div>
                          )}
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            )}
            {runsTotal > RUNS_PAGE_SIZE && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <button
                  disabled={runsOffset === 0}
                  onClick={() =>
                    setRunsOffset(Math.max(0, runsOffset - RUNS_PAGE_SIZE))
                  }
                  className="px-2 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40"
                >
                  {t("chat.workflowRunsPrev")}
                </button>
                <span className="text-xs text-gray-500">
                  {runsOffset + 1}–
                  {Math.min(runsOffset + RUNS_PAGE_SIZE, runsTotal)} /{" "}
                  {runsTotal}
                </span>
                <button
                  disabled={runsOffset + RUNS_PAGE_SIZE >= runsTotal}
                  onClick={() => setRunsOffset(runsOffset + RUNS_PAGE_SIZE)}
                  className="px-2 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40"
                >
                  {t("chat.workflowRunsNext")}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
