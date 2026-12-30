import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCronStore } from "../../stores/cronStore";
import { useOnceOnMount } from "../../hooks/useOnceOnMount";
import { SkeletonCard } from "../common/Skeleton";
import CronExecutionHistory from "../Cron/CronExecutionHistory";
import RunningTasksCard from "../RunningTasksCard";
import CronStatsGrid from "./cron/CronStatsGrid";
import CronSchedulerStatusBar from "./cron/CronSchedulerStatusBar";
import CronQuickTemplates, {
  type CronQuickTemplate,
} from "./cron/CronQuickTemplates";
import CronBatchActionBar from "./cron/CronBatchActionBar";
import CronListToolbar, {
  type CronSortBy,
  type CronStatusFilter,
} from "./cron/CronListToolbar";
import CronTaskRow from "./cron/CronTaskRow";
import CronCreateModal from "./cron/CronCreateModal";
import { createEmptyCronForm, type CronFormState } from "./cron/cronForm";
import { useConfigStore } from "../../stores/configStore";
import { DEFAULT_TIMEZONE } from "../../constants/locale";
import type { CronTask } from "../../types";
import { httpLegacy as http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import {
  buildStrategyOptions,
  type AgentCatalogEntry,
  type AgentStrategyOption,
} from "./agentAdvanced/agentAdvancedSelectors";

/** 从任务响应回填编辑表单（Phase 2-2） */
function formFromTask(task: CronTask): CronFormState {
  const base = createEmptyCronForm();
  // #2349：回填投递方式，避免编辑 origin 任务时被重置为 local
  if (task.deliver === "origin" || task.deliver === "local") {
    base.deliver = task.deliver;
  }
  const schedule = task.schedule;
  const tz = schedule?.tz ?? base.timezone;
  let scheduleMode: CronFormState["scheduleMode"] = base.scheduleMode;
  let expression = task.expression ?? "";
  let everyValue = base.everyValue;
  let atHour = base.atHour;
  let atMinute = base.atMinute;
  let atDate = base.atDate;
  let atSecond = base.atSecond;
  if (schedule?.kind === "interval") {
    scheduleMode = "every";
    everyValue = schedule.minutes ?? 30;
  } else if (schedule?.kind === "once" && schedule.runAt) {
    scheduleMode = "at";
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz || undefined,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).formatToParts(new Date(schedule.runAt));
      const part = (type: Intl.DateTimeFormatPartTypes): string =>
        parts.find((p) => p.type === type)?.value ?? "";
      atHour = part("hour") || atHour;
      atMinute = part("minute") || atMinute;
      atSecond = part("second") || atSecond;
      atDate = `${part("year")}-${part("month")}-${part("day")}`;
    } catch {
      // @ignore-catch — 时区回填失败保留默认时间（仅 UI 回填，不影响提交）
    }
  } else if (schedule?.kind === "rrule" && schedule.rrule) {
    scheduleMode = "rrule";
    expression = schedule.rrule;
  } else if (schedule?.expr) {
    expression = schedule.expr;
  }
  const target =
    task.executionMode === "lightweight"
      ? "lightweight"
      : task.target?.kind === "session"
        ? "session"
        : task.target?.kind === "new"
          ? "new"
          : "new_once";
  return {
    ...base,
    name: task.name,
    prompt: task.prompt ?? task.description ?? "",
    description: task.description ?? "",
    enabled: task.enabled,
    scheduleMode,
    expression,
    everyValue,
    atHour,
    atMinute,
    atDate,
    atSecond,
    silent: Boolean(task.silent),
    agentId: task.agentId ?? "",
    timezone: tz,
    target,
    targetSessionId:
      task.target?.kind === "session" ? task.target.sessionId : "",
    targetWorkspacePath:
      (task.target as { workspacePath?: string } | undefined)?.workspacePath ??
      "",
  };
}

function buildCronPayload(
  form: CronFormState,
  options?: { includeEnabled?: boolean },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: form.name.trim(),
    prompt: form.prompt.trim(),
    ...(options?.includeEnabled !== false ? { enabled: form.enabled } : {}),
    scheduleMode: form.scheduleMode,
    silent: form.silent,
    agentId: form.agentId.trim(),
    deliver: form.deliver || "local",
    ...(form.target === "lightweight" ? { executionMode: "lightweight" } : {}),
    target:
      form.target === "session"
        ? { kind: "session", sessionId: form.targetSessionId.trim() }
        : form.target === "lightweight"
          ? { kind: "new_once" }
          : {
              kind: form.target,
              ...(form.targetWorkspacePath.trim()
                ? { workspacePath: form.targetWorkspacePath.trim() }
                : {}),
            },
  };
  if (form.scheduleMode === "cron") {
    payload.expression = form.expression.trim();
  } else if (form.scheduleMode === "rrule") {
    payload.rrule = form.expression.trim();
  } else if (form.scheduleMode === "every") {
    payload.everyValue = form.everyValue;
    payload.everyUnit = form.everyUnit;
  } else if (form.scheduleMode === "at") {
    payload.atHour = form.atHour;
    payload.atMinute = form.atMinute;
    if (form.atDate.trim()) payload.atDate = form.atDate.trim();
    payload.atSecond = form.atSecond || "00";
  } else {
    payload.time = form.time;
    if (form.scheduleMode === "weekly") {
      payload.weekdays = form.weekdays
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n));
    }
    if (form.scheduleMode === "monthly") {
      payload.dayOfMonth = Number(form.dayOfMonth);
    }
  }
  return payload;
}

function CronPage() {
  const { t } = useTranslation();
  const { config } = useConfigStore();
  const appTimezone =
    typeof config.timezone === "string" && config.timezone.trim()
      ? config.timezone.trim()
      : DEFAULT_TIMEZONE;
  const {
    tasks,
    isLoading,
    saving,
    schedulerStatus,
    statusLoading,
    loadTasks,
    loadStatus,
    toggleTask,
    deleteTask,
    cleanupEnded,
    runTaskNow,
    createTask,
    updateTask,
  } = useCronStore();

  const [activeTab, setActiveTab] = useState<"tasks" | "history">("tasks");
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<CronStatusFilter>("all");
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [sortBy, setSortBy] = useState<CronSortBy>("lastRun");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("desc");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingTask, setEditingTask] = useState<CronTask | null>(null);
  const [formConflict, setFormConflict] = useState<string | null>(null);

  useEffect(() => {
    setSelectedTaskIds((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(tasks.map((task) => task.id));
      const next = prev.filter((id) => validIds.has(id));
      if (
        next.length === prev.length &&
        next.every((id, index) => id === prev[index])
      ) {
        return prev;
      }
      return next;
    });
  }, [tasks]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [newCronForm, setNewCronForm] =
    useState<CronFormState>(createEmptyCronForm);
  /** P2-1：可委派的 Agent 角色（打开新建弹窗时按目录刷新） */
  const [agentOptions, setAgentOptions] = useState<AgentStrategyOption[]>([]);
  const [notification, setNotification] = useState<{
    message: string;
    type: "success" | "error" | "info";
  } | null>(null);

  // M15（2026-10-30）：首屏只拉一次 —— StrictMode 下 effect 双执行会各请求 2 次
  // （真机实测 `GET /v1/cron`、`GET /v1/cron/status` 各 2 次）。
  useOnceOnMount(() => {
    loadTasks();
    loadStatus();
  });
  // 每 30s 刷新调度器状态
  useEffect(() => {
    const interval = setInterval(() => {
      loadStatus();
    }, 30000);
    return () => clearInterval(interval);
  }, [loadStatus]);

  const showNotification = (
    message: string,
    type: "success" | "error" | "info" = "info",
  ) => {
    setNotification({ message, type });
    setTimeout(() => setNotification(null), 3000);
  };

  const loadAgentOptions = () => {
    void (async () => {
      try {
        const res = await http.get<{ entries: AgentCatalogEntry[] }>(
          "/v1/agents/catalog",
        );
        setAgentOptions(buildStrategyOptions(res.entries ?? []));
      } catch (e) {
        handleClientError(
          e,
          { module: "views:CronPage", action: "loadAgentOptions" },
          "warn",
        );
      }
    })();
  };

  /** P2-1：打开新建弹窗并刷新可选 Agent 角色（失败时仅无下拉，不影响创建） */
  const openCreateModal = () => {
    setEditingTask(null);
    setFormConflict(null);
    // issue #2277：进入新建始终使用空白表单（保留应用时区），避免沿用最近编辑内容
    setNewCronForm({ ...createEmptyCronForm(), timezone: appTimezone });
    setShowCreateModal(true);
    loadAgentOptions();
  };

  const openEditModal = (task: CronTask) => {
    setEditingTask(task);
    setFormConflict(null);
    setNewCronForm({ ...formFromTask(task), timezone: appTimezone });
    setShowCreateModal(true);
    loadAgentOptions();
  };

  const filteredTasks = tasks
    .filter((task) => {
      const matchesSearch =
        !searchQuery ||
        task.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        task.description?.toLowerCase().includes(searchQuery.toLowerCase());
      // 生命周期筛选：已结束（completed）/失败（failed）单独归类，paused = 未启用且未结束未失败
      const isEnded = task.state?.startsWith("comp") ?? false;
      // issue #2331：失败任务不再归入 Paused，并提供 Failed 筛选项
      const isFailed =
        task.status === "error" ||
        (task.state?.startsWith("fail") ?? false) ||
        task.lastStatus === "failed";
      const matchesStatus =
        statusFilter === "all" ||
        (statusFilter === "enabled"
          ? task.enabled && !isEnded && !isFailed
          : statusFilter === "pausedJobs"
            ? !task.enabled && !isEnded && !isFailed
            : statusFilter === "failed"
              ? isFailed
              : isEnded);
      return matchesSearch && matchesStatus;
    })
    .sort((a, b) => {
      const multiplier = sortOrder === "asc" ? 1 : -1;
      if (sortBy === "name") {
        return multiplier * (a.name || "").localeCompare(b.name || "");
      }
      if (sortBy === "nextRun") {
        return multiplier * ((a.nextRun || 0) - (b.nextRun || 0));
      }
      return multiplier * ((a.lastRun || 0) - (b.lastRun || 0));
    });

  const isAllSelected =
    filteredTasks.length > 0 &&
    filteredTasks.every((task) => selectedTaskIds.includes(task.id));

  const toggleSelectAll = () => {
    if (isAllSelected) {
      setSelectedTaskIds([]);
    } else {
      setSelectedTaskIds(filteredTasks.map((task) => task.id));
    }
  };

  const toggleSelectTask = (taskId: string) => {
    setSelectedTaskIds((prev) =>
      prev.includes(taskId)
        ? prev.filter((id) => id !== taskId)
        : [...prev, taskId],
    );
  };

  const handleBatchExecute = async () => {
    if (selectedTaskIds.length === 0) return;
    // issue #2353：逐项执行，单项失败不中断剩余任务，并仅保留失败项选中
    let successCount = 0;
    const failedIds: string[] = [];
    for (const id of selectedTaskIds) {
      try {
        await runTaskNow(id);
        successCount += 1;
      } catch {
        failedIds.push(id);
      }
    }
    setSelectedTaskIds(failedIds);
    // issue #2222：执行后刷新任务列表与调度器状态
    try {
      await loadTasks();
      await loadStatus();
    } catch {
      // @ignore-catch — 刷新失败不改变批量执行结果
    }
    if (failedIds.length === 0) {
      showNotification(
        t("cron.executeSuccess", "Executed successfully"),
        "success",
      );
    } else {
      showNotification(
        t(
          "cron.batchPartialFailed",
          "Executed {{success}}, failed {{failed}}",
          { success: successCount, failed: failedIds.length },
        ),
        "error",
      );
    }
  };

  const handleBatchDelete = async () => {
    if (selectedTaskIds.length === 0) return;
    if (!confirm(t("cron.batchDeleteConfirm", "Delete selected tasks?")))
      return;
    // issue #2353：逐项删除，失败项保留选中，继续处理其余任务
    let successCount = 0;
    const failedIds: string[] = [];
    for (const id of selectedTaskIds) {
      try {
        await deleteTask(id);
        successCount += 1;
      } catch {
        failedIds.push(id);
      }
    }
    setSelectedTaskIds(failedIds);
    try {
      await loadTasks();
      await loadStatus();
    } catch {
      // @ignore-catch — 刷新失败不改变批量删除结果
    }
    if (failedIds.length === 0) {
      showNotification(
        t("cron.deleteSuccess", "Deleted successfully"),
        "success",
      );
    } else {
      showNotification(
        t(
          "cron.batchPartialFailed",
          "Executed {{success}}, failed {{failed}}",
          { success: successCount, failed: failedIds.length },
        ),
        "error",
      );
    }
  };

  const handleCleanupEnded = async () => {
    if (!confirm(t("cron.cleanupEndedConfirm", "Delete all ended tasks?")))
      return;
    try {
      const deleted = await cleanupEnded();
      showNotification(
        t("cron.cleanupEndedDone", "Cleaned up {{count}} ended task(s)", {
          count: deleted,
        }),
        "success",
      );
    } catch (e) {
      // @ignore-catch — 失败已通过 showNotification 向用户展示，保留列表供重试
      showNotification(
        e instanceof Error
          ? e.message
          : t("cron.cleanupFailed", "Cleanup failed"),
        "error",
      );
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    try {
      await deleteTask(taskId);
      showNotification(
        t("cron.deleteSuccess", "Deleted successfully"),
        "success",
      );
    } catch (e) {
      // @ignore-catch — 删除失败已通过 showNotification 提示，任务行保留供重试
      showNotification(
        e instanceof Error
          ? e.message
          : t("cron.deleteFailed", "Delete failed"),
        "error",
      );
    }
  };

  const handleRunTaskNow = async (taskId: string) => {
    try {
      await runTaskNow(taskId);
      // issue #2222：立即执行后刷新列表/状态，避免 lastRun/lastStatus 保持旧值
      try {
        await loadTasks();
        await loadStatus();
      } catch {
        // @ignore-catch — 刷新失败不改变执行结果
      }
      showNotification(
        t("cron.executeSuccess", "Executed successfully"),
        "success",
      );
    } catch (e) {
      showNotification(
        e instanceof Error
          ? e.message
          : t("cron.executeFailed", "Execution failed"),
        "error",
      );
    }
  };

  const handleToggleTask = async (taskId: string, enabled: boolean) => {
    try {
      await toggleTask(taskId, enabled);
    } catch (e) {
      showNotification(
        e instanceof Error
          ? e.message
          : t("cron.toggleFailed", "Failed to toggle task status"),
        "error",
      );
    }
  };

  const handleCreateCronTask = async () => {
    const form = newCronForm;
    const missingSchedule =
      (form.scheduleMode === "cron" && !form.expression.trim()) ||
      (form.scheduleMode === "rrule" && !form.expression.trim()) ||
      (form.scheduleMode === "daily" && !form.time.trim()) ||
      (form.scheduleMode === "weekly" && !form.time.trim()) ||
      (form.scheduleMode === "monthly" && !form.dayOfMonth.trim());
    if (!form.name.trim() || !form.prompt.trim() || missingSchedule) {
      showNotification(
        t(
          "cron.fillRequired",
          "Please fill in task name, execution content, and schedule",
        ),
        "info",
      );
      return;
    }
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const payload = buildCronPayload(
        form,
        editingTask
          ? { includeEnabled: form.enabled !== editingTask.enabled }
          : undefined,
      );
      if (editingTask) {
        await updateTask(editingTask.id, {
          ...payload,
          ...(editingTask.updatedAt !== undefined
            ? { expectedUpdatedAt: editingTask.updatedAt }
            : {}),
        });
        showNotification(
          t("cron.updateSuccess", "Cron task updated"),
          "success",
        );
      } else {
        await createTask(payload as never);
        showNotification(
          t("cron.createSuccess", "Cron task created successfully"),
          "success",
        );
      }
      setShowCreateModal(false);
      setEditingTask(null);
      setFormConflict(null);
      setNewCronForm(createEmptyCronForm());
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const conflict = /冲突|conflict/i.test(message);
      const conflictText = conflict
        ? t(
            "cron.conflictKeepDraft",
            "任务已在其他位置更新，当前修改已保留，请刷新后重试",
          )
        : null;
      setFormConflict(conflictText);
      showNotification(
        conflictText ?? (message || t("cron.createFailed", "Create failed")),
        "error",
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  /** 套用预设模板 */
  const applyTemplate = (template: CronQuickTemplate) => {
    setNewCronForm((prev) => ({
      ...prev,
      scheduleMode: template.scheduleMode,
      expression: template.cronExpr ?? prev.expression,
      everyValue: template.everyValue ?? prev.everyValue,
      everyUnit: template.everyUnit ?? prev.everyUnit,
      atHour: template.atHour ?? prev.atHour,
      atMinute: template.atMinute ?? prev.atMinute,
    }));
  };

  /** 关闭新建/编辑弹窗（遮罩点击：只关闭，不重置——与拆分前一致） */
  const closeCreateModal = () => {
    setShowCreateModal(false);
    setEditingTask(null);
    setFormConflict(null);
  };

  /** 取消新建/编辑（关闭并重置表单） */
  const cancelCreateModal = () => {
    setShowCreateModal(false);
    setEditingTask(null);
    setFormConflict(null);
    setNewCronForm(createEmptyCronForm());
  };

  return (
    <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      {notification && (
        <div
          className={`fixed top-4 right-4 z-50 px-4 py-3 rounded-lg shadow-lg text-sm font-medium transition-all ${
            notification.type === "success"
              ? "bg-green-500 text-white"
              : notification.type === "error"
                ? "bg-red-500 text-white"
                : "bg-blue-500 text-white"
          }`}
        >
          {notification.message}
        </div>
      )}

      <div className="max-w-5xl mx-auto p-6">
        {/* 运行中任务卡片（批次 4：与下方 CronStatsGrid 同源，不再自行取数） */}
        <div className="mb-4">
          <RunningTasksCard tasks={tasks} />
        </div>

        {/* 调度器状态栏 */}
        <CronSchedulerStatusBar
          status={schedulerStatus}
          loading={statusLoading}
        />

        <div className="flex items-center justify-between mb-6">
          <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            {t("cron.pageTitle", "定时任务")}
          </h2>
          <button
            onClick={openCreateModal}
            disabled={saving}
            className="px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving
              ? t("cron.creating", "创建中...")
              : t("cron.newTask", "新建任务")}
          </button>
        </div>

        <div className="flex items-center gap-1 mb-6 border-b border-gray-200 dark:border-gray-700">
          <button
            onClick={() => setActiveTab("tasks")}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === "tasks"
                ? "border-blue-500 text-blue-600 dark:text-blue-400"
                : "border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
          >
            {t("cron.tabTasks")}
          </button>
          <button
            onClick={() => setActiveTab("history")}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === "history"
                ? "border-blue-500 text-blue-600 dark:text-blue-400"
                : "border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
            }`}
          >
            {t("cron.tabHistory")}
          </button>
        </div>

        {activeTab === "tasks" && (
          <>
            <CronStatsGrid tasks={tasks} />

            <CronQuickTemplates
              onApply={(template) => {
                openCreateModal();
                applyTemplate(template);
              }}
            />

            {selectedTaskIds.length > 0 && (
              <CronBatchActionBar
                count={selectedTaskIds.length}
                saving={saving}
                onClear={() => setSelectedTaskIds([])}
                onExecute={handleBatchExecute}
                onDelete={handleBatchDelete}
              />
            )}

            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {t("cron.appTimezone", "应用时区")}: {appTimezone}
              </span>
              <button
                onClick={handleCleanupEnded}
                disabled={saving}
                className="px-3 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40"
              >
                {t("cron.cleanupEnded", "Clean up ended tasks")}
              </button>
            </div>

            <CronListToolbar
              isAllSelected={isAllSelected}
              allDisabled={filteredTasks.length === 0}
              onToggleSelectAll={toggleSelectAll}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              sortBy={sortBy}
              onSortByChange={setSortBy}
              sortOrder={sortOrder}
              onToggleSortOrder={() =>
                setSortOrder(sortOrder === "asc" ? "desc" : "asc")
              }
              filteredCount={filteredTasks.length}
              isLoading={isLoading}
              onRefresh={loadTasks}
            />

            <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
              {isLoading && filteredTasks.length === 0 ? (
                <div className="p-4 space-y-3">
                  <SkeletonCard count={3} />
                </div>
              ) : filteredTasks.length === 0 ? (
                <div className="text-center py-12 text-gray-400 dark:text-gray-500">
                  {t("cron.noMatchingTasks", "No matching tasks")}
                  <p className="text-sm mt-2">
                    {t("cron.noMatchingDesc", "Try adjusting filters")}
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-700/50">
                  {filteredTasks.map((task) => (
                    <CronTaskRow
                      key={task.id}
                      task={task}
                      selected={selectedTaskIds.includes(task.id)}
                      expanded={expandedTaskId === task.id}
                      saving={saving}
                      cooldownMs={
                        task.target?.kind === "new"
                          ? (schedulerStatus?.deliveryLimits
                              ?.newTargetMinDeliveryIntervalMs ?? 60_000)
                          : (schedulerStatus?.deliveryLimits
                              ?.minDeliveryIntervalMs ?? 60_000)
                      }
                      onToggleSelect={() => toggleSelectTask(task.id)}
                      onRunNow={() => void handleRunTaskNow(task.id)}
                      onEdit={() => openEditModal(task)}
                      onToggleEnabled={() =>
                        void handleToggleTask(task.id, !task.enabled)
                      }
                      onDelete={() => handleDeleteTask(task.id)}
                      onToggleExpand={() =>
                        setExpandedTaskId(
                          expandedTaskId === task.id ? null : task.id,
                        )
                      }
                    />
                  ))}
                </ul>
              )}
            </div>
          </>
        )}

        {activeTab === "history" && (
          <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
            <CronExecutionHistory tasks={tasks} />
          </div>
        )}
      </div>

      {showCreateModal && (
        <CronCreateModal
          form={newCronForm}
          setForm={setNewCronForm}
          agentOptions={agentOptions}
          submitting={isSubmitting}
          mode={editingTask ? "edit" : "create"}
          errorMessage={formConflict}
          onClose={closeCreateModal}
          onCancel={cancelCreateModal}
          onSubmit={handleCreateCronTask}
        />
      )}
    </div>
  );
}

export default CronPage;
