/**
 * TaskBoardPage — 团队共享任务板（Phase 2 Task 2-1 · WF-BMK-6）
 *
 * 数据全部来自真实后端 `GET/POST/PUT/DELETE /v1/kanban`（单表 `kanban_cards`，与
 * `kanban` 工具同源）。展示列 / 派生状态 / ready / 认领者 / 依赖 / 读范围提示 / revision，
 * 认领-完成-释放-重开走 `POST /v1/kanban/:id/<action>`（CAS 冲突如实显示）。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  kanbanService,
  type KanbanCard,
  type KanbanTaskAction,
} from "../../services/planService";
import { handleClientError } from "../../utils/handleError";

const COLUMNS = ["backlog", "todo", "in_progress", "done"] as const;
const PRIORITIES = ["low", "medium", "high"] as const;

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function TaskBoardPage() {
  const { t } = useTranslation();
  const [cards, setCards] = useState<KanbanCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [columnId, setColumnId] = useState<string>("todo");
  const [priority, setPriority] = useState<string>("medium");
  const [teamId, setTeamId] = useState("");
  const [blockedByText, setBlockedByText] = useState("");
  const [writeScopesText, setWriteScopesText] = useState("");

  const [filterTeam, setFilterTeam] = useState("");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [filterOwner, setFilterOwner] = useState("");
  const [readyOnly, setReadyOnly] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setCards(await kanbanService.list());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const showError = (err: unknown) => {
    handleClientError(err, {
      module: "views:TaskBoardPage",
      action: "kanbanMutation",
    });
    const message = errorText(err);
    setError(
      message.includes("TEAM_TASK_STALE_REVISION")
        ? t("chat.taskBoardConflict")
        : message,
    );
  };

  const handleCreate = async () => {
    if (!title.trim()) {
      setError(t("chat.taskBoardTitleRequired"));
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const blockedBy = splitList(blockedByText);
      const writeScopes = splitList(writeScopesText);
      await kanbanService.create({
        title: title.trim(),
        description: description.trim() || undefined,
        columnId,
        priority: priority as (typeof PRIORITIES)[number],
        ...(teamId.trim() ? { teamId: teamId.trim() } : {}),
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(writeScopes.length > 0 ? { writeScopes } : {}),
      });
      setTitle("");
      setDescription("");
      setTeamId("");
      setBlockedByText("");
      setWriteScopesText("");
      setNotice(t("chat.taskBoardCreated"));
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  const handleAction = async (card: KanbanCard, action: KanbanTaskAction) => {
    setError(null);
    setNotice(null);
    try {
      await kanbanService.act(card.id, action, card.revision);
      setNotice(t("chat.taskBoardUpdated"));
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  const handleMove = async (card: KanbanCard, targetColumn: string) => {
    if (targetColumn === card.columnId) return;
    setError(null);
    setNotice(null);
    try {
      await kanbanService.move(card.id, targetColumn);
      setNotice(t("chat.taskBoardUpdated"));
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  const handleDelete = async (card: KanbanCard) => {
    if (!window.confirm(t("chat.taskBoardDeleteConfirm", { title: card.title }))) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await kanbanService.delete(card.id);
      setNotice(t("chat.taskBoardDeleted"));
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  const renderCard = (card: KanbanCard) => {
    const owner = card.ownerName || card.ownerAgentId;
    const warnings = card.writeScopeWarnings ?? [];
    return (
      <div
        key={card.id}
        data-card-id={card.id}
        draggable
        onDragStart={(e) => {
          e.dataTransfer?.setData("text/plain", card.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        }}
        className="rounded border border-gray-200 dark:border-gray-700 p-3 space-y-2 text-sm cursor-grab"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="font-medium break-words">{card.title}</span>
          <span className="text-xs text-gray-400 shrink-0 font-mono">
            {card.revision !== undefined ? `r${card.revision}` : ""}
          </span>
        </div>
        {card.description && (
          <p className="text-xs text-gray-500 dark:text-gray-400 break-words">
            {card.description}
          </p>
        )}
        <div className="flex flex-wrap gap-1 text-xs">
          <span className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800">
            {t(`chat.taskBoardPriority_${card.priority}`)}
          </span>
          {card.status && (
            <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-300">
              {t(`chat.taskBoardStatus_${card.status}`)}
            </span>
          )}
          {card.status === "pending" && card.ready === true && (
            <span className="px-1.5 py-0.5 rounded bg-green-50 text-green-600 dark:bg-green-900/20 dark:text-green-300">
              {t("chat.taskBoardReady")}
            </span>
          )}
          {card.status === "pending" && card.ready === false && (
            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-600 dark:bg-amber-900/20 dark:text-amber-300">
              {t("chat.taskBoardBlocked")}
            </span>
          )}
        </div>
        {(owner || card.teamId) && (
          <div className="text-xs text-gray-500 space-y-0.5">
            {owner && (
              <div>
                {t("chat.taskBoardOwner")}: {owner}
              </div>
            )}
            {card.teamId && (
              <div>
                {t("chat.taskBoardTeam")}: {card.teamId}
              </div>
            )}
          </div>
        )}
        {card.blockedBy && card.blockedBy.length > 0 && (
          <div className="text-xs text-gray-500 break-all">
            {t("chat.taskBoardDependencies")}: {card.blockedBy.join(", ")}
          </div>
        )}
        {card.writeScopes && card.writeScopes.length > 0 && (
          <div className="text-xs text-gray-500 break-all">
            {t("chat.taskBoardWriteScopesDisplay")}: {card.writeScopes.join(", ")}
          </div>
        )}
        {warnings.length > 0 && (
          <div className="text-xs text-amber-600 dark:text-amber-400 break-all">
            {t("chat.taskBoardWriteScopeWarning")}: {warnings.join("; ")}
          </div>
        )}
        {card.tags.length > 0 && (
          <div className="flex flex-wrap gap-1 text-xs text-gray-500">
            {card.tags.map((tag) => (
              <span key={tag}>#{tag}</span>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {card.status === "pending" && (
            <button
              onClick={() => void handleAction(card, "claim")}
              className="px-2 py-0.5 text-xs rounded border border-blue-300 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20"
            >
              {t("chat.taskBoardClaim")}
            </button>
          )}
          {card.status === "in_progress" && (
            <>
              <button
                onClick={() => void handleAction(card, "complete")}
                className="px-2 py-0.5 text-xs rounded border border-green-300 text-green-600 hover:bg-green-50 dark:hover:bg-green-900/20"
              >
                {t("chat.taskBoardComplete")}
              </button>
              <button
                onClick={() => void handleAction(card, "release")}
                className="px-2 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                {t("chat.taskBoardRelease")}
              </button>
            </>
          )}
          {card.status === "completed" && (
            <button
              onClick={() => void handleAction(card, "reopen")}
              className="px-2 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              {t("chat.taskBoardReopen")}
            </button>
          )}
          <select
            aria-label={t("chat.taskBoardMoveTo")}
            value={card.columnId}
            onChange={(e) => void handleMove(card, e.target.value)}
            className="px-1.5 py-0.5 text-xs rounded border border-gray-300 dark:border-gray-600 bg-transparent"
          >
            {COLUMNS.map((col) => (
              <option key={col} value={col}>
                {t(`chat.taskBoardColumn_${col}`)}
              </option>
            ))}
          </select>
          <button
            onClick={() => void handleDelete(card)}
            className="px-2 py-0.5 text-xs rounded border border-red-300 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20"
          >
            {t("chat.taskBoardDelete")}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {t("chat.taskBoardTitle")}
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {t("chat.taskBoardSubtitle")}
          </p>
        </div>
        <button
          onClick={() => void refresh()}
          className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
        >
          {t("chat.taskBoardRefresh")}
        </button>
      </div>

      {(loading || error || notice) && (
        <div className="space-y-1">
          {loading && (
            <p className="text-sm text-gray-500">{t("chat.taskBoardLoading")}</p>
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

      <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3 flex flex-wrap items-end gap-3">
        <label className="text-xs text-gray-600 dark:text-gray-400">
          {t("chat.taskBoardFilterTeam")}
          <input
            aria-label={t("chat.taskBoardFilterTeam")}
            value={filterTeam}
            onChange={(e) => setFilterTeam(e.target.value)}
            className="mt-1 w-36 px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
          />
        </label>
        <label className="text-xs text-gray-600 dark:text-gray-400">
          {t("chat.taskBoardFilterStatus")}
          <select
            aria-label={t("chat.taskBoardFilterStatus")}
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="mt-1 px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
          >
            <option value="all">{t("chat.taskBoardFilterStatusAll")}</option>
            <option value="pending">{t("chat.taskBoardStatus_pending")}</option>
            <option value="in_progress">
              {t("chat.taskBoardStatus_in_progress")}
            </option>
            <option value="completed">
              {t("chat.taskBoardStatus_completed")}
            </option>
          </select>
        </label>
        <label className="text-xs text-gray-600 dark:text-gray-400">
          {t("chat.taskBoardFilterOwner")}
          <input
            aria-label={t("chat.taskBoardFilterOwner")}
            value={filterOwner}
            onChange={(e) => setFilterOwner(e.target.value)}
            className="mt-1 w-36 px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
          />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400 pb-1.5">
          <input
            type="checkbox"
            checked={readyOnly}
            onChange={(e) => setReadyOnly(e.target.checked)}
          />
          {t("chat.taskBoardFilterReadyOnly")}
        </label>
        {(filterTeam.trim() ||
          filterStatus !== "all" ||
          filterOwner.trim() ||
          readyOnly) && (
          <button
            onClick={() => {
              setFilterTeam("");
              setFilterStatus("all");
              setFilterOwner("");
              setReadyOnly(false);
            }}
            className="px-2 py-1.5 text-xs rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t("chat.taskBoardFilterClear")}
          </button>
        )}
      </div>

      <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">
          {t("chat.taskBoardNewCard")}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="text-xs text-gray-600 dark:text-gray-400">
            {t("chat.taskBoardCardTitle")}
            <input
              aria-label={t("chat.taskBoardCardTitle")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            />
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400">
            {t("chat.taskBoardPriority")}
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            >
              {PRIORITIES.map((item) => (
                <option key={item} value={item}>
                  {t(`chat.taskBoardPriority_${item}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400">
            {t("chat.taskBoardColumn")}
            <select
              value={columnId}
              onChange={(e) => setColumnId(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            >
              {COLUMNS.map((col) => (
                <option key={col} value={col}>
                  {t(`chat.taskBoardColumn_${col}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400 md:col-span-2">
            {t("chat.taskBoardCardDescription")}
            <input
              aria-label={t("chat.taskBoardCardDescription")}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            />
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400">
            {t("chat.taskBoardTeamId")}
            <input
              aria-label={t("chat.taskBoardTeamId")}
              value={teamId}
              onChange={(e) => setTeamId(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            />
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400">
            {t("chat.taskBoardBlockedBy")}
            <input
              aria-label={t("chat.taskBoardBlockedBy")}
              value={blockedByText}
              onChange={(e) => setBlockedByText(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            />
          </label>
          <label className="text-xs text-gray-600 dark:text-gray-400 md:col-span-2">
            {t("chat.taskBoardWriteScopes")}
            <input
              aria-label={t("chat.taskBoardWriteScopes")}
              value={writeScopesText}
              onChange={(e) => setWriteScopesText(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 bg-transparent"
            />
          </label>
        </div>
        <button
          onClick={() => void handleCreate()}
          className="px-3 py-1.5 text-sm rounded bg-blue-600 text-white hover:bg-blue-700"
        >
          {t("chat.taskBoardCreate")}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {COLUMNS.map((col) => {
          const teamQuery = filterTeam.trim().toLowerCase();
          const ownerQuery = filterOwner.trim().toLowerCase();
          const columnCards = cards.filter((card) => {
            if (card.columnId !== col) return false;
            if (
              teamQuery &&
              !(card.teamId ?? "").toLowerCase().includes(teamQuery)
            ) {
              return false;
            }
            if (filterStatus !== "all" && card.status !== filterStatus) {
              return false;
            }
            if (ownerQuery) {
              const owner = `${card.ownerName ?? ""} ${
                card.ownerAgentId ?? ""
              }`.toLowerCase();
              if (!owner.includes(ownerQuery)) return false;
            }
            if (readyOnly && card.ready !== true) return false;
            return true;
          });
          return (
            <div
              key={col}
              data-column={col}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const id = e.dataTransfer?.getData("text/plain");
                const dragged = cards.find((item) => item.id === id);
                if (dragged) void handleMove(dragged, col);
              }}
              className="space-y-2"
            >
              <h2 className="text-sm font-medium text-gray-700 dark:text-gray-300">
                {t(`chat.taskBoardColumn_${col}`)} ({columnCards.length})
              </h2>
              {columnCards.length === 0 ? (
                <p className="text-xs text-gray-400">
                  {t("chat.taskBoardEmpty")}
                </p>
              ) : (
                columnCards.map(renderCard)
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
