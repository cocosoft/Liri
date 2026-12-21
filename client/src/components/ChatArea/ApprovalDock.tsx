/**
 * ApprovalDock — 当前会话的待审批停靠栏（2026-12-21）
 *
 * 位置：ChatArea 底部、`StatusFloatBar` **上方**（审批操作从消息流移到浮动状态栏上方，
 * 与"运行状态"同屏可见，不再埋在历史消息里）。
 *
 * 数据源与全局面板同源：`usePendingApprovalsStore`（`GET /v1/inbox?status=pending`），
 * 这里只过滤当前会话的卡片；批准/拒绝复用既有 `POST /v1/inbox/:id/reply` 与
 * `isInboxReplyApplied` 判据（不新增后端接口）。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PendingApprovalItem } from "../../stores/pendingApprovalsStore";
import { usePendingApprovalsStore } from "../../stores/pendingApprovalsStore";
import { useToastStore } from "../../stores/toastStore";
import { useChatStore } from "../../stores/chat";
import { http } from "../../services/httpClient";
import {
  inboxReplyNotAppliedReason,
  isInboxReplyApplied,
} from "./inboxReplyResult";
import {
  APPROVAL_RISK_LABEL_KEYS,
  APPROVAL_WORKSPACE_LABEL_KEYS,
  isHighRiskApproval,
  isOutsideWorkspaceMarker,
} from "./approvalBadges";
import { approvalExpiryView } from "./approvalExpiry";

const MAX_VISIBLE = 3;

export default function ApprovalDock({
  sessionId,
  fluid = false,
}: {
  sessionId?: string;
  fluid?: boolean;
}) {
  const { t } = useTranslation();
  const items = usePendingApprovalsStore((s) => s.items);
  const load = usePendingApprovalsStore((s) => s.load);
  const reply = usePendingApprovalsStore((s) => s.reply);
  const removeItem = usePendingApprovalsStore((s) => s.removeItem);
  const openPanel = usePendingApprovalsStore((s) => s.openPanel);
  const addToast = useToastStore((s) => s.addToast);

  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [batchReplying, setBatchReplying] = useState(false);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(
    null,
  );

  // 切换会话 / 首次进入时静默拉一次（SSE 已负责后续刷新；失败不打扰用户）
  useEffect(() => {
    if (!sessionId) return;
    void load({ silent: true });
  }, [sessionId, load]);

  // 过期倒计时心跳（30s）：有 expiresAt 时驱动重算剩余分钟
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (
      !sessionId ||
      !items.some(
        (item) => item.sessionId === sessionId && typeof item.expiresAt === "number",
      )
    ) {
      return;
    }
    const timer = setInterval(() => setClockTick((v) => v + 1), 30_000);
    return () => clearInterval(timer);
  }, [items, sessionId]);

  const sessionItems = sessionId
    ? items.filter((item) => item.sessionId === sessionId)
    : [];
  if (sessionItems.length === 0) return null;

  const visible = sessionItems.slice(0, MAX_VISIBLE);
  const hiddenCount = sessionItems.length - visible.length;

  /**
   * 2026-12-21：批量批准当前会话全部待审批卡（复用 `/v1/inbox/approve-all`，
   * 与旧消息内批量入口同源 —— 服务端只触发一次续跑）。
   */
  const handleApproveAll = async () => {
    if (batchReplying || replyingId || !sessionId || sessionItems.length < 2) {
      return;
    }
    setBatchReplying(true);
    setFailed(null);
    try {
      const ids = sessionItems.map((item) => item.id);
      const res = await http.post<{
        applied?: boolean;
        resolved?: string[];
      }>("/v1/inbox/approve-all", {
        sessionId,
        reply: "approve",
        ids,
      });
      if (!res.ok) {
        setFailed({
          id: "__batch__",
          message: res.error?.message || t("common.failed"),
        });
        return;
      }
      const data = res.data as
        | { applied?: boolean; resolved?: string[] }
        | undefined;
      if (data?.applied !== true) {
        setFailed({
          id: "__batch__",
          message: t("chat.inboxApproveAllNone"),
        });
        void load({ silent: true });
        return;
      }
      const resolved = data.resolved ?? [];
      for (const resolvedId of resolved) {
        removeItem(resolvedId);
        useChatStore.getState().markApprovalResolved(resolvedId);
      }
      useChatStore.getState().nudgeRuntimeProbe();
      addToast("success", t("chat.inboxApproveAllToast", { count: resolved.length }));
      void load({ silent: true });
    } catch (e) {
      // @ignore-catch — 批量审批失败已通过 Dock 内 failed 状态就地提示，不静默吞错
      setFailed({
        id: "__batch__",
        message: e instanceof Error ? e.message : t("common.failed"),
      });
    } finally {
      setBatchReplying(false);
    }
  };

  const handleReply = async (id: string, value: "approve" | "deny") => {
    if (replyingId) return;
    setReplyingId(id);
    setFailed(null);
    try {
      const res = await reply(id, value);
      if (!res.ok) {
        setFailed({ id, message: res.error?.message || t("common.failed") });
        return;
      }
      if (!isInboxReplyApplied(res.data)) {
        const message =
          inboxReplyNotAppliedReason(res.data) || t("common.failed");
        setFailed({ id, message });
        // 未生效通常是已过期/已被处理 ⇒ 以服务端为准刷新列表（过期卡应消失）
        removeItem(id);
        void load({ silent: true });
        // 审批已失效 ⇒ 立即重拉运行态，刷新状态栏「待审批」徽标
        useChatStore.getState().nudgeRuntimeProbe();
        return;
      }
      removeItem(id);
      useChatStore.getState().markApprovalResolved(id);
      // 审批已落定 ⇒ 立即重拉运行态（后端已释放 requires_action / 可能已开始续跑）
      useChatStore.getState().nudgeRuntimeProbe();
      addToast(
        "success",
        value === "deny"
          ? t("chat.inboxDeniedHint")
          : t("chat.inboxRepliedToast", {
              label: t("chat.inboxReplyApprove"),
            }),
      );
    } catch (e) {
      // @ignore-catch — 审批回复失败已通过 failed 状态内联提示，不静默吞错
      setFailed({
        id,
        message: e instanceof Error ? e.message : t("common.failed"),
      });
    } finally {
      setReplyingId(null);
    }
  };

  return (
    <div className="w-full px-3">
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div className="mb-1.5 rounded-xl border border-amber-200/70 bg-amber-50/80 p-2.5 shadow-sm dark:border-amber-800/50 dark:bg-amber-950/30">
          <div className="flex items-center gap-2">
            <span className="text-sm">⏳</span>
            <span className="text-xs font-semibold text-amber-800 dark:text-amber-300">
              {t("pendingApprovals.dockTitle", { count: sessionItems.length })}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {sessionItems.length > 1 && (
                <button
                  type="button"
                  onClick={() => void handleApproveAll()}
                  disabled={batchReplying || replyingId !== null}
                  title={t("chat.inboxApproveAllHint")}
                  className="rounded-md bg-green-500 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-green-600 disabled:opacity-50"
                >
                  {batchReplying
                    ? t("pendingApprovals.processing")
                    : t("chat.inboxApproveAll", {
                        count: sessionItems.length,
                      })}
                </button>
              )}
              <button
                type="button"
                onClick={() => openPanel()}
                className="text-[11px] font-medium text-amber-700 underline-offset-2 hover:underline dark:text-amber-300"
              >
                {t("pendingApprovals.viewAll")}
              </button>
            </div>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-amber-700/90 dark:text-amber-300/80">
            {t("pendingApprovals.dockHint")}
          </p>
          {failed?.id === "__batch__" && (
            <p className="mt-1 text-[11px] text-red-600 dark:text-red-400 break-words">
              {failed.message}
            </p>
          )}

          <div className="mt-2 space-y-1.5">
            {visible.map((item) => (
              <DockItem
                key={item.id}
                item={item}
                busy={replyingId === item.id}
                disabled={replyingId !== null || batchReplying}
                failure={failed?.id === item.id ? failed.message : undefined}
                onReply={(value) => void handleReply(item.id, value)}
              />
            ))}
          </div>
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => openPanel()}
              className="mt-1.5 w-full rounded-md py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-100/70 dark:text-amber-300 dark:hover:bg-amber-900/30"
            >
              {t("pendingApprovals.count", {
                count: sessionItems.length,
              })}{" "}
              · {t("pendingApprovals.viewAll")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function DockItem({
  item,
  busy,
  disabled,
  failure,
  onReply,
}: {
  item: PendingApprovalItem;
  busy: boolean;
  disabled: boolean;
  failure?: string;
  onReply: (value: "approve" | "deny") => void;
}) {
  const { t } = useTranslation();
  const expiry = approvalExpiryView(item.expiresAt);
  return (
    <div className="rounded-lg border border-amber-200/60 bg-white/90 p-2 dark:border-amber-800/40 dark:bg-gray-800/80">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-gray-800 dark:text-gray-200">
          {item.title}
        </span>
        {item.toolName && (
          <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[10px] text-gray-600 dark:bg-gray-700 dark:text-gray-300">
            {item.toolName}
          </span>
        )}
        {item.risk && (
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isHighRiskApproval(item.risk)
                ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                : "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
            }`}
          >
            {APPROVAL_RISK_LABEL_KEYS[item.risk]
              ? t(APPROVAL_RISK_LABEL_KEYS[item.risk])
              : item.risk}
          </span>
        )}
        {item.workspaceMarker && (
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isOutsideWorkspaceMarker(item.workspaceMarker)
                ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300"
                : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300"
            }`}
          >
            {APPROVAL_WORKSPACE_LABEL_KEYS[item.workspaceMarker]
              ? t(APPROVAL_WORKSPACE_LABEL_KEYS[item.workspaceMarker])
              : item.workspaceMarker}
          </span>
        )}
        {expiry && (
          <span
            className={`shrink-0 text-[10px] ${
              expiry.expired
                ? "text-red-500"
                : expiry.minutes <= 5
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-gray-400"
            }`}
          >
            {expiry.expired
              ? t("pendingApprovals.expiresSoon")
              : t("chat.expiresInMinutes", { count: expiry.minutes })}
          </span>
        )}
      </div>
      {item.message && (
        <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-[11px] text-gray-600 dark:text-gray-400">
          {item.message}
        </p>
      )}
      <div className="mt-1.5 flex items-center gap-2">
        <button
          type="button"
          onClick={() => onReply("approve")}
          disabled={disabled}
          className="rounded-md bg-green-500 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-green-600 disabled:opacity-50"
        >
          {busy ? t("pendingApprovals.processing") : t("chat.inboxReplyApprove")}
        </button>
        <button
          type="button"
          onClick={() => onReply("deny")}
          disabled={disabled}
          className="rounded-md bg-red-500 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-600 disabled:opacity-50"
        >
          {busy ? t("pendingApprovals.processing") : t("chat.inboxReplyReject")}
        </button>
        {failure && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-red-600 dark:text-red-400">
            {failure}
          </span>
        )}
      </div>
    </div>
  );
}
