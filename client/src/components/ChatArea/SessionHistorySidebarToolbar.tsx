import type { TFunction } from "i18next";
import { FILTER_LABELS } from "./sessionHistorySidebarModel";
import type { SessionFilter, SessionGroupMode } from "./sessionListPrefs";

/**
 * 会话历史侧栏工具区：过滤 tabs、分区筛选、批量管理工具栏、分组模式切换。
 * P2 合并门禁：自 SessionHistorySidebar.tsx 抽出以控制文件行数。
 */
interface SessionHistorySidebarToolbarProps {
  t: TFunction;
  filterTab: SessionFilter;
  onFilterChange: (tab: SessionFilter) => void;
  debouncedQuery: string;
  filteredCount: number;
  emptyCount: number;
  showEmptySessions: boolean;
  onToggleEmptySessions: () => void;
  availableSections: string[];
  sectionFilter: string;
  onSectionFilterChange: (value: string) => void;
  manageMode: boolean;
  selectedCount: number;
  allVisibleSelected: boolean;
  batchSectionInput: string;
  onBatchSectionInputChange: (value: string) => void;
  batchBusy: boolean;
  onToggleSelectAll: () => void;
  onExitManage: () => void;
  onBatchSetSection: () => void | Promise<void>;
  onBatchPin: () => void | Promise<void>;
  onBatchExport: () => void;
  onRequestBatchDelete: () => void;
  scopeProjectId?: string;
  hasProjectGroups: boolean;
  groupMode: SessionGroupMode;
  onGroupModeChange: (mode: SessionGroupMode) => void;
}

export default function SessionHistorySidebarToolbar({
  t,
  filterTab,
  onFilterChange,
  debouncedQuery,
  filteredCount,
  emptyCount,
  showEmptySessions,
  onToggleEmptySessions,
  availableSections,
  sectionFilter,
  onSectionFilterChange,
  manageMode,
  selectedCount,
  allVisibleSelected,
  batchSectionInput,
  onBatchSectionInputChange,
  batchBusy,
  onToggleSelectAll,
  onExitManage,
  onBatchSetSection,
  onBatchPin,
  onBatchExport,
  onRequestBatchDelete,
  scopeProjectId,
  hasProjectGroups,
  groupMode,
  onGroupModeChange,
}: SessionHistorySidebarToolbarProps) {
  return (
    <>
      {/* 过滤 tabs / chips（2026-12-07 P2-1：新增运行中 / 待审批 / 异常）
          2026-12-21：收窄内边距 + 隐藏滚动条 —— 5 个 tab 在 242px 侧栏内完整显示，
          不再出现常驻白色横向滚动条与「异常」被裁切（保留 overflow-x-auto 兜底极窄场景） */}
      <div className="flex items-center gap-0.5 px-2 py-1.5 border-b border-gray-200 dark:border-gray-700 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {(Object.keys(FILTER_LABELS) as SessionFilter[]).map((tab) => (
          <button
            key={tab}
            onClick={() => onFilterChange(tab)}
            className={`px-1 py-0.5 text-[11px] rounded whitespace-nowrap shrink-0 transition-colors ${
              filterTab === tab
                ? "bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400 font-medium"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            }`}
            data-testid={`session-filter-${tab}`}
          >
            {t(FILTER_LABELS[tab])}
          </button>
        ))}
        {/* 2026-12-07：搜索时展示结果数；无搜索时展示空会话折叠开关 */}
        {debouncedQuery.trim() ? (
          <span
            className="ml-auto text-[10px] text-gray-400 dark:text-gray-500"
            data-testid="session-search-count"
          >
            {t("chat.searchResultCount", { count: filteredCount })}
          </span>
        ) : emptyCount > 0 ? (
          <button
            type="button"
            onClick={() => onToggleEmptySessions()}
            aria-pressed={showEmptySessions}
            title={t("chat.emptySessionsToggleHint")}
            className={`ml-auto px-2 py-0.5 text-xs rounded transition-colors ${
              showEmptySessions
                ? "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-medium"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            }`}
            data-testid="empty-sessions-toggle"
          >
            {t("chat.emptySessionsToggle", {
              count: emptyCount,
            })}
          </button>
        ) : null}
      </div>

      {/* 2026-12-25：会话分区筛选（仅存在分区标签时显示） */}
      {availableSections.length > 0 && (
        <div className="flex items-center gap-1 px-2 py-1 border-b border-gray-200 dark:border-gray-700">
          <span className="text-[10px] text-gray-400 dark:text-gray-500 shrink-0">
            分区
          </span>
          <select
            value={sectionFilter}
            onChange={(e) => {
              onSectionFilterChange(e.target.value);
            }}
            data-testid="session-section-filter"
            aria-label="按分区筛选会话"
            className="flex-1 min-w-0 text-[11px] bg-transparent text-gray-600 dark:text-gray-300 focus:outline-none"
          >
            <option value="all">全部分区</option>
            {availableSections.map((section) => (
              <option key={section} value={section}>
                #{section}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* 2026-12-07（P2-3）：批量管理工具栏 */}
      {manageMode && (
        <div className="px-3 py-1.5 border-b border-gray-200 dark:border-gray-700 space-y-1">
          <div className="flex items-center gap-2 text-[11px]">
            <button
              type="button"
              onClick={onToggleSelectAll}
              className="text-gray-500 dark:text-gray-400 hover:text-blue-500 dark:hover:text-blue-400"
              data-testid="session-select-all"
            >
              {allVisibleSelected
                ? t("chat.clearSelection")
                : t("chat.selectAll")}
            </button>
            <span
              className="text-gray-400 dark:text-gray-500"
              data-testid="session-selected-count"
            >
              {t("chat.selectedCount", { count: selectedCount })}
            </span>
            <button
              type="button"
              onClick={() => onExitManage()}
              className="ml-auto text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
            >
              {t("chat.exitManage")}
            </button>
          </div>
          <div className="flex items-center gap-1">
            <input
              value={batchSectionInput}
              maxLength={40}
              onChange={(e) => onBatchSectionInputChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void onBatchSetSection();
              }}
              placeholder={t(
                "chat.batchSectionPlaceholder",
                "分区（留空清除）",
              )}
              data-testid="batch-section-input"
              className="flex-1 min-w-0 px-1.5 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-600 dark:text-gray-300"
            />
            <button
              type="button"
              onClick={() => void onBatchSetSection()}
              disabled={selectedCount === 0 || batchBusy}
              data-testid="batch-section-apply"
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchSectionApply", "应用分区")}
            </button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void onBatchPin()}
              disabled={selectedCount === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchPin")}
            </button>
            <button
              type="button"
              onClick={onBatchExport}
              disabled={selectedCount === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchExport")}
            </button>
            <button
              type="button"
              onClick={() => onRequestBatchDelete()}
              disabled={selectedCount === 0 || batchBusy}
              className="px-2 py-0.5 text-[11px] rounded border border-red-200 dark:border-red-800 text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t("chat.batchDelete")}
            </button>
          </div>
        </div>
      )}

      {/* 2026-12-07（P1-1）：分组视图切换（项目作用域 / 无项目数据时不显示） */}
      {!scopeProjectId &&
        (hasProjectGroups || availableSections.length > 0) && (
          <div className="flex items-center gap-1 px-3 py-1 border-b border-gray-200 dark:border-gray-700">
            {(
              [
                "time",
                ...(hasProjectGroups ? (["project"] as const) : []),
                ...(availableSections.length > 0 ? (["section"] as const) : []),
              ] as SessionGroupMode[]
            ).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => onGroupModeChange(mode)}
                aria-pressed={groupMode === mode}
                className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                  groupMode === mode
                    ? "bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 font-medium"
                    : "text-gray-400 dark:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
                }`}
                data-testid={`session-group-mode-${mode}`}
              >
                {mode === "time"
                  ? t("chat.groupByTime")
                  : mode === "project"
                    ? t("chat.groupByProject")
                    : t("chat.groupBySection", "按分区")}
              </button>
            ))}
          </div>
        )}
    </>
  );
}
