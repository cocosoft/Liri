/**
 * 会话列表项组件
 *
 * 从 SessionHistorySidebar 中提取，渲染单个会话条目的：
 * - 工作空间归属前缀、来源标签、标题、时间、轮次
 * - 编辑态（双击重命名）
 * - 删除按钮（hover 显示）
 * - 右键菜单触发
 */
import { useRef, useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import SessionTitle from "./SessionTitle";
import { createLogger } from "@/utils/logger";
import { formatRelativeTime } from "../../utils/format";
import { resolveSessionBadge } from "../../utils/sessionStatus";
import { shouldShowSourceLabel } from "../../utils/sessionGrouping";
import { useRootStore } from "../../stores/root-store";
import type { SessionStatus } from "../../types";

import { useSessionControlStore } from "../../stores/sessionControlStore";

const logger = createLogger("components:chat:sessionListItem");

interface SessionListItemProps {
  session: {
    id: string;
    title: string;
    updatedAt: string;
    source?: string;
    roundCount?: number;
    messageCount: number;
    workspaceId?: string | null;
    /** 持久化状态（#23：`paused` / `error` 需要可见徽标） */
    status?: SessionStatus;
    /** A6（2026-12-02）：崩溃恢复 / 启动对账标记 ⇒ 徽标悬停补真实原因 */
    crashRecovery?: string;
    statusReconcile?: string;
    hasUnread?: boolean;
    /** 2026-12-25：会话分区标签（源：metadata.section 展平） */
    section?: string;
  };
  isActive: boolean;
  isEditing: boolean;
  editTitle: string;
  pinned: boolean;
  isDreamProcessed: boolean;
  /** §4.3-8 增强①：该会话是**消息正文**命中（用于与"仅标题命中"区分） */
  contentHit?: boolean;
  /** §4.3-8 增强②：正文命中的首个片段（用于列表内上下文预览） */
  contentSnippet?: string;
  /** 2026-12-07：当前搜索词（用于片段高亮） */
  searchQuery?: string;
  /** 2026-12-07：键盘上下键选中的行（与当前会话区分） */
  keyboardActive?: boolean;
  /** 2026-12-07（P2-3）：批量管理模式 */
  manageMode?: boolean;
  /** 2026-12-07（P2-3）：该行是否已选中 */
  selected?: boolean;
  /** 2026-12-07（P2-3）：切换选中状态 */
  onToggleSelect?: (id: string) => void;
  /**
   * U-04（2026-10-19）：该会话的实时状态。
   * 非当前会话也要可见 —— 挂起/流式时侧栏若显示“空闲”，恢复后就变成“假空闲”。
   */
  streamState?: "streaming" | "paused" | null;
  /** Task 3-3（可选）：目标为该会话的启用定时任务摘要 */
  activeCronTasks?: Array<{ name: string; nextRun?: number }>;
  getSourceLabel: (source?: string) => string;
  onSwitch: (id: string) => void;
  onDoubleClick: (id: string, title: string) => void;
  onEditTitleChange: (title: string) => void;
  onEditBlur: () => void;
  onEditKeyDown: (e: React.KeyboardEvent) => void;
  onDelete: (e: React.MouseEvent, id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  /** 2026-12-07：行内 `⋯` 按钮打开同一套会话菜单 */
  onOpenMenu: (e: React.MouseEvent, id: string) => void;
}

/** 搜索结果片段高亮：按查询词切分纯文本（FTS snippet 不含 HTML），避免 innerHTML */
function highlightSnippet(text: string, query?: string): ReactNode {
  const needle = query?.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let index = lower.indexOf(needle, cursor);
  let key = 0;
  while (index >= 0) {
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(
      <mark
        key={`hit-${key++}`}
        className="bg-amber-200/70 dark:bg-amber-500/30 text-inherit rounded-sm"
      >
        {text.slice(index, index + needle.length)}
      </mark>,
    );
    cursor = index + needle.length;
    index = lower.indexOf(needle, cursor);
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function SessionListItem({
  session,
  isActive,
  isEditing,
  editTitle,
  pinned: _pinned,
  isDreamProcessed,
  contentHit = false,
  contentSnippet,
  searchQuery,
  keyboardActive = false,
  manageMode = false,
  selected = false,
  onToggleSelect,
  streamState = null,
  activeCronTasks,
  getSourceLabel,
  onSwitch,
  onDoubleClick,
  onEditTitleChange,
  onEditBlur,
  onEditKeyDown,
  onDelete,
  onContextMenu,
  onOpenMenu,
}: SessionListItemProps) {
  const { t } = useTranslation();
  // 工作空间归属信息（用于显示归属前缀）
  const worktrees = useRootStore((s) => s.worktrees);
  // #2851：每行仅订阅自己的控制态条目，其他会话更新不触发本行重渲染
  const controlEntry = useSessionControlStore(
    (s) => s.sessions[session.id],
  );
  const effectiveSession = controlEntry?.status
    ? {
        ...session,
        status: controlEntry.status as SessionStatus,
      }
    : session;
  const effectiveStreamState: "streaming" | "paused" | null =
    streamState ?? (controlEntry?.streaming ? "streaming" : null);
  const workspaceName = session.workspaceId
    ? worktrees[session.workspaceId]?.name
    : null;
  /** #23：状态徽标；2026-11-21 追加「审批已过期（未执行）」（正常态返回 null，不渲染） */
  const statusBadge = resolveSessionBadge(effectiveSession);
  /** A6（2026-12-02）：徽标提示 = 通用说明 + 真实原因摘要（后端有持久化标记时才有） */
  const statusHint = statusBadge
    ? statusBadge.reasonKey
      ? `${t(statusBadge.hintKey)} ${t(statusBadge.reasonKey)}`
      : t(statusBadge.hintKey)
    : "";
  const activeCronSummary =
    activeCronTasks
      ?.map((task) => {
        const next = task.nextRun
          ? ` · ${new Date(task.nextRun).toLocaleString()}`
          : "";
        return `${task.name}${next}`;
      })
      .join("\n") ?? "";

  // R4 修复：单击延迟 250ms 执行切换，双击时第一次点击被取消——
  // 原 onClick + onDoubleClick 并存，双击先触发 2 次切换再重命名
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingClickIdRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    },
    [],
  );

  const handleItemClick = (id: string) => {
    if (pendingClickIdRef.current !== null) {
      clearTimeout(clickTimerRef.current!);
      clickTimerRef.current = null;
      const prevId = pendingClickIdRef.current;
      pendingClickIdRef.current = null;
      if (prevId === id) {
        // 同一会话双击：取消单击切换，交给 onDoubleClick（重命名）
        // 竞态排查：双击取消切换——若单击切换仍发生，说明 250ms 窗口被突破
        logger.info("sessionListItem:clickCancelledByDblClick", {
          sessionId: id,
          dblClickWindowMs: 250,
        });
        return;
      }
      // 不同会话连点：先执行上一个待定切换，避免丢切换
      // 竞态排查：连点不同会话——记录先后顺序与切换次序
      logger.info("sessionListItem:rapidClickDifferentSession", {
        firstId: prevId,
        secondId: id,
      });
      onSwitch(prevId);
    }
    pendingClickIdRef.current = id;
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      pendingClickIdRef.current = null;
      logger.info("sessionListItem:switch", { sessionId: id });
      onSwitch(id);
    }, 250);
  };

  return (
    <div
      key={session.id}
      id={`session-item-${session.id}`}
      onContextMenu={(e) => onContextMenu(e, session.id)}
      className={`relative flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors group ${
        isActive
          ? "bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400"
          : selected
            ? "bg-blue-50 dark:bg-blue-900/30 text-gray-700 dark:text-gray-200"
            : "hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-600 dark:text-gray-400"
      }${keyboardActive && !isActive ? " ring-1 ring-blue-400/70 bg-blue-50/60 dark:bg-blue-900/30" : ""}`}
    >
      <button
        onClick={() =>
          manageMode
            ? onToggleSelect?.(session.id)
            : handleItemClick(session.id)
        }
        onDoubleClick={() => {
          if (!manageMode) onDoubleClick(session.id, session.title);
        }}
        className="flex-1 flex items-center gap-2 truncate text-left min-w-0"
      >
        {manageMode && (
          <span
            aria-hidden
            className={`w-4 h-4 rounded border flex items-center justify-center flex-shrink-0 text-[10px] leading-none ${
              selected
                ? "bg-blue-500 border-blue-500 text-white"
                : "border-gray-300 dark:border-gray-600"
            }`}
          >
            {selected ? "✓" : ""}
          </span>
        )}
        {isEditing ? (
          <input
            type="text"
            id={`session-title-edit-${session.id}`}
            value={editTitle}
            onChange={(e) => onEditTitleChange(e.target.value)}
            onBlur={onEditBlur}
            onKeyDown={onEditKeyDown}
            autoFocus
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-gray-700 border border-blue-300 dark:border-blue-600 rounded px-1 py-0.5 text-sm w-full outline-none"
          />
        ) : (
          <div className="flex-1 min-w-0">
            <div className="truncate flex items-center gap-1">
              {isDreamProcessed && (
                <span
                  className="inline-block w-2 h-2 rounded-full bg-green-400 dark:bg-green-500 flex-shrink-0"
                  title={t("chat.dreamCondensed")}
                />
              )}
              {/* §4.3-8 增强①：正文命中标记 —— 区分"标题命中"与"消息正文命中" */}
              {contentHit && (
                <span
                  className="text-[10px] leading-4 px-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 flex-shrink-0"
                  title={t("chat.contentMatch")}
                >
                  {t("chat.contentMatch")}
                </span>
              )}
              {/* 工作空间归属前缀
                  N-11：模块归属分支已移除 —— 会话列表按「当前模块」过滤
                  （SessionHistorySidebar 只保留 moduleType === 当前模块的行），
                  故每行模块归属必然相同、显示即冗余；跨模块归属在全局搜索中呈现。 */}
              {workspaceName && (
                <span className="text-[10px] text-gray-400 dark:text-gray-500 flex-shrink-0 mr-0.5">
                  {workspaceName}
                  <span className="mx-0.5 opacity-50">/</span>
                </span>
              )}
              {effectiveStreamState && (
                <span
                  role="status"
                  className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${
                    effectiveStreamState === "paused"
                      ? "bg-amber-400 dark:bg-amber-500"
                      : "bg-green-500 dark:bg-green-400 animate-pulse"
                  }`}
                  title={t(
                    effectiveStreamState === "paused"
                      ? "chat.pausedStatus"
                      : "chat.streamingLabel",
                  )}
                  aria-label={t(
                    effectiveStreamState === "paused"
                      ? "chat.pausedStatus"
                      : "chat.streamingLabel",
                  )}
                />
              )}
              {/* #23：持久化状态徽标 —— `paused` / `error` 会话此前与正常会话外观相同，
                  用户必须能一眼看出"这轮没正常结束"（悬停给出说明，不暴露内部错误细节）。
                  2026-12-07：改为「圆点 + 短词」，不再用背景胶囊挤占标题宽度。 */}
              {statusBadge && (
                <span
                  role="status"
                  className={`inline-flex items-center gap-1 flex-shrink-0 text-[10px] leading-4 ${
                    statusBadge.tone === "danger"
                      ? "text-red-600 dark:text-red-400"
                      : "text-amber-600 dark:text-amber-400"
                  }`}
                  title={statusHint}
                  aria-label={statusHint}
                  data-testid={`session-status-${session.id}`}
                >
                  <span
                    aria-hidden
                    className={`inline-block w-1.5 h-1.5 rounded-full ${
                      statusBadge.tone === "danger"
                        ? "bg-red-500"
                        : "bg-amber-500"
                    }`}
                  />
                  {t(statusBadge.shortLabelKey ?? statusBadge.labelKey)}
                </span>
              )}
              {activeCronTasks && activeCronTasks.length > 0 && (
                <span
                  role="status"
                  title={activeCronSummary}
                  aria-label={t("cron.sessionCronIndicator", {
                    count: activeCronTasks.length,
                  })}
                  className="inline-flex items-center gap-0.5 flex-shrink-0 text-[10px] leading-4 text-amber-600 dark:text-amber-400"
                >
                  <span aria-hidden>⏰</span>
                  {activeCronTasks.length}
                </span>
              )}
              {session.hasUnread && (
                <span
                  data-testid={`session-unread-${session.id}`}
                  title={t("chat.unreadSession", "有未读")}
                  aria-label={t("chat.unreadSession", "有未读")}
                  className="inline-block w-2 h-2 rounded-full bg-blue-500 dark:bg-blue-400 flex-shrink-0"
                />
              )}
              <SessionTitle
                text={session.title}
                fallback={t("chat.untitledSession")}
                className="flex-1 min-w-0"
              />
            </div>
            <div className="text-xs text-gray-400 dark:text-gray-500 truncate">
              {/* 2026-12-07：Web 是桌面端默认来源，逐行展示只是噪音；仅跨渠道来源保留 */}
              {session.section ? (
                <span
                  className="font-medium text-blue-500/80 dark:text-blue-400/80 mr-1"
                  title={`分区：${session.section}`}
                >
                  #{session.section}
                </span>
              ) : null}
              {shouldShowSourceLabel(session.source) ? (
                <span className="font-medium text-gray-400 dark:text-gray-500 mr-1">
                  {getSourceLabel(session.source)}
                </span>
              ) : null}
              {formatRelativeTime(session.updatedAt)}
              {(session.roundCount ?? Math.ceil(session.messageCount / 2)) >
                0 &&
                ` · ${t("chat.roundCountSuffix", {
                  count:
                    session.roundCount ?? Math.ceil(session.messageCount / 2),
                })}`}
            </div>
            {/* §4.3-8 增强②：正文命中片段预览（仅当搜索命中消息正文时出现） */}
            {contentSnippet ? (
              <div
                className="text-xs text-gray-400 dark:text-gray-500 truncate italic mt-0.5"
                title={contentSnippet}
              >
                {highlightSnippet(contentSnippet, searchQuery)}
              </div>
            ) : null}
          </div>
        )}
      </button>
      {!isEditing && !manageMode && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpenMenu(e, session.id);
          }}
          className="opacity-60 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity p-1 text-gray-400 hover:text-blue-500 dark:text-gray-500 dark:hover:text-blue-400 flex-shrink-0"
          title={t("chat.moreActions")}
          aria-label={t("chat.moreActions")}
        >
          <svg
            className="w-3.5 h-3.5"
            fill="currentColor"
            viewBox="0 0 24 24"
            aria-hidden
          >
            <circle cx="5" cy="12" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="19" cy="12" r="2" />
          </svg>
        </button>
      )}
      {!isEditing && !manageMode && (
        <button
          onClick={(e) => onDelete(e, session.id)}
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity p-1 hover:text-red-500 dark:hover:text-red-400 flex-shrink-0"
          title={t("chat.deleteSession")}
          aria-label={t("chat.deleteSession")}
        >
          <svg
            className="w-3.5 h-3.5"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
        </button>
      )}
    </div>
  );
}

export default SessionListItem;
