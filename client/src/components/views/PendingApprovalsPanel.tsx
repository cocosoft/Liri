/**
 * PendingApprovalsPanel — 全局待审批面板（2026-12-12）
 *
 * 入口在 `Header`（盾牌图标 + 角标），数据来自 `usePendingApprovalsStore`
 * （`GET /v1/inbox`，不带 sessionId）。
 *
 * 为什么需要：聊天内的审批卡只挂在对应会话的消息流里（`InboxBlock`）。HTTP/API
 * 直调（`POST /v1/tools/:name/execute`）等**不属于任何聊天回合**的调用触发的卡
 * 在 UI 上原本完全没有入口 ⇒ 这里提供统一的查看与就地批准/拒绝。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  groupPendingApprovalsBySession,
  usePendingApprovalsStore,
} from "../../stores/pendingApprovalsStore";
import {
  inboxReplyNotAppliedReason,
  isInboxReplyApplied,
} from "../ChatArea/inboxReplyResult";
import {
  APPROVAL_RISK_LABEL_KEYS,
  APPROVAL_WORKSPACE_LABEL_KEYS,
  isHighRiskApproval,
  isOutsideWorkspaceMarker,
} from "../ChatArea/approvalBadges";
import { currentLocale } from "../../utils/format";
import { useChatStore } from "../../stores/chat";
import { http } from "../../services/httpClient";
import { approvalExpiryView } from "../ChatArea/approvalExpiry";

function formatCreatedAt(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString(currentLocale());
}

export default function PendingApprovalsPanel() {
  const { t } = useTranslation();
  const panelOpen = usePendingApprovalsStore((s) => s.panelOpen);
  const closePanel = usePendingApprovalsStore((s) => s.closePanel);
  const items = usePendingApprovalsStore((s) => s.items);
  const total = usePendingApprovalsStore((s) => s.total);
  const loading = usePendingApprovalsStore((s) => s.loading);
  const loadFailed = usePendingApprovalsStore((s) => s.loadFailed);
  const load = usePendingApprovalsStore((s) => s.load);
  const reply = usePendingApprovalsStore((s) => s.reply);
  const removeItem = usePendingApprovalsStore((s) => s.removeItem);
  /** 正在处理的那一条（避免并发点击同一张卡） */
  const [replyingId, setReplyingId] = useState<string | null>(null);
  /** 正在批量批准的会话 id（同会话一次落地，服务端只触发一次续跑） */
  const [batchSessionId, setBatchSessionId] = useState<string | null>(null);
  /** 单卡失败原因（就地内联：位置本身说明"哪一张卡没处理成功"） */
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(
    null,
  );

  // ESC 关闭（与 NotificationPanel 同口径）
  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePanel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panelOpen, closePanel]);

  // 2026-12-21：过期倒计时心跳（30s），与停靠栏同口径
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!panelOpen || !items.some((item) => typeof item.expiresAt === "number")) {
      return;
    }
    const timer = setInterval(() => setClockTick((v) => v + 1), 30_000);
    return () => clearInterval(timer);
  }, [panelOpen, items]);

  if (!panelOpen) return null;

  const handleApproveAllForSession = async (
    sessionId: string,
    ids: string[],
  ) => {
    if (replyingId || batchSessionId || ids.length === 0) return;
    setBatchSessionId(sessionId);
    setFailed(null);
    try {
      const res = await http.post<{
        applied?: boolean;
        resolved?: string[];
      }>("/v1/inbox/approve-all", { sessionId, reply: "approve", ids });
      if (!res.ok) {
        setFailed({
          id: sessionId,
          message: res.error?.message || t("common.failed"),
        });
        return;
      }
      const data = res.data as
        | { applied?: boolean; resolved?: string[] }
        | undefined;
      if (data?.applied !== true) {
        void load({ silent: true });
        return;
      }
      for (const resolvedId of data.resolved ?? []) {
        removeItem(resolvedId);
        useChatStore.getState().markApprovalResolved(resolvedId);
      }
      useChatStore.getState().nudgeRuntimeProbe();
      await load({ silent: true });
    } catch (e) {
      // @ignore-catch — 批量审批失败已在面板内标注原因，不静默吞错
      setFailed({
        id: sessionId,
        message: e instanceof Error ? e.message : t("common.failed"),
      });
    } finally {
      setBatchSessionId(null);
    }
  };

  const handleReply = async (id: string, value: string) => {
    if (replyingId) return;
    setReplyingId(id);
    setFailed(null);
    try {
      const res = await reply(id, value);
      if (!res.ok) {
        setFailed({ id, message: res.error?.message || t("common.failed") });
        // 2026-12-21：失败后也以服务端为准刷新（可能已过期/已被处理，避免列表残留失效卡）
        void load({ silent: true });
        return;
      }
      if (!isInboxReplyApplied(res.data)) {
        // HTTP 200 也可能没生效（过期/已处理）——就地如实告知，不显示成功
        setFailed({
          id,
          message: inboxReplyNotAppliedReason(res.data) || t("common.failed"),
        });
        void load({ silent: true });
        return;
      }
      // 生效 ⇒ 本地立即落定（消息流锚点/工具卡 + 全局列表 + 运行态徽标同源刷新）
      removeItem(id);
      useChatStore.getState().markApprovalResolved(id);
      useChatStore.getState().nudgeRuntimeProbe();
      // 与服务端对齐（该卡已不再是 pending）
      await load({ silent: true });
    } finally {
      setReplyingId(null);
    }
  };

  return (
    <>
      <div
        className="fixed inset-0 bg-black/30 z-40 transition-opacity"
        onClick={closePanel}
      />

      <div
        className="fixed right-0 top-0 bottom-0 w-[440px] max-w-[100vw] bg-white dark:bg-gray-900 shadow-2xl z-50 flex flex-col"
        style={{ animation: "slideIn 300ms cubic-bezier(0.16,1,0.3,1)" }}
      >
        {/* 头部 */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 dark:border-gray-800">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="text-base font-semibold text-gray-800 dark:text-gray-200">
              {t("pendingApprovals.title")}
            </h2>
            {total > 0 && (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {t("pendingApprovals.count", { count: total })}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void load()}
              disabled={loading}
              className="text-xs text-blue-500 hover:text-blue-600 disabled:opacity-40 font-medium px-2 py-1"
            >
              {loading
                ? t("pendingApprovals.refreshing")
                : t("pendingApprovals.refresh")}
            </button>
            <button
              onClick={closePanel}
              className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 p-1"
              aria-label={t("common.close")}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* 说明：这也是 API 直调等非聊天回合审批卡的唯一入口 */}
        <p className="px-4 py-2 text-xs text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800">
          {t("pendingApprovals.hint")}
        </p>

        {/* 列表 */}
        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2">
          {loadFailed && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-xs">
              <span>{t("pendingApprovals.loadFailed")}</span>
              <button
                onClick={() => void load()}
                className="font-medium underline"
              >
                {t("pendingApprovals.retry")}
              </button>
            </div>
          )}

          {!loading && !loadFailed && items.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16 text-gray-400 dark:text-gray-500">
              <p className="text-sm">{t("pendingApprovals.empty")}</p>
            </div>
          )}

          {groupPendingApprovalsBySession(items).map((group) => (
            <div key={group.sessionId ?? "__no_session__"} className="space-y-2">
              <div className="px-1 pt-1 text-[11px] font-medium text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                <span>{t("pendingApprovals.sourceSession")}:</span>
                <span className="font-mono truncate">
                  {group.sessionId ?? t("pendingApprovals.noSession")}
                </span>
                <span className="ml-auto shrink-0">
                  {t("pendingApprovals.count", { count: group.items.length })}
                </span>
                {group.sessionId && group.items.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleApproveAllForSession(
                        group.sessionId!,
                        group.items.map((item) => item.id),
                      )
                    }
                    disabled={
                      replyingId !== null ||
                      batchSessionId !== null ||
                      loading
                    }
                    title={t("chat.inboxApproveAllHint")}
                    className="shrink-0 rounded-md bg-green-500 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-green-600 disabled:opacity-50"
                  >
                    {batchSessionId === group.sessionId
                      ? t("pendingApprovals.processing")
                      : t("chat.inboxApproveAll", {
                          count: group.items.length,
                        })}
                  </button>
                )}
              </div>
              {failed && group.sessionId && failed.id === group.sessionId && (
                <p className="px-1 text-xs text-red-600 dark:text-red-400 break-words">
                  {failed.message}
                </p>
              )}
              {group.items.map((item) => {
                const busy = replyingId === item.id;
                return (
                  <div
                    key={item.id}
                    className="p-3.5 rounded-lg bg-white dark:bg-gray-800/50 border border-gray-100 dark:border-gray-800"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-sm font-medium text-gray-800 dark:text-gray-200 min-w-0 break-words">
                        {item.title}
                      </div>
                      {item.toolName && (
                        <span className="shrink-0 text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 font-mono">
                          {item.toolName}
                        </span>
                      )}
                    </div>

                    {(item.risk || item.workspaceMarker) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {item.risk && (
                          <span
                            className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${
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
                            className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${
                              isOutsideWorkspaceMarker(item.workspaceMarker)
                                ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300"
                                : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300"
                            }`}
                          >
                            {APPROVAL_WORKSPACE_LABEL_KEYS[item.workspaceMarker]
                              ? t(
                                  APPROVAL_WORKSPACE_LABEL_KEYS[
                                    item.workspaceMarker
                                  ],
                                )
                              : item.workspaceMarker}
                          </span>
                        )}
                      </div>
                    )}

                    {item.message && (
                      <p className="mt-1 text-xs text-gray-600 dark:text-gray-400 whitespace-pre-wrap break-words line-clamp-3">
                        {item.message}
                      </p>
                    )}

                    <div className="mt-2 flex items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
                      {(() => {
                        const expiry = approvalExpiryView(item.expiresAt);
                        if (!expiry) return null;
                        return (
                          <span
                            className={`shrink-0 ${
                              expiry.expired
                                ? "text-red-500"
                                : expiry.minutes <= 5
                                  ? "text-amber-600 dark:text-amber-400"
                                  : ""
                            }`}
                          >
                            {expiry.expired
                              ? t("pendingApprovals.expiresSoon")
                              : t("chat.expiresInMinutes", {
                                  count: expiry.minutes,
                                })}
                          </span>
                        );
                      })()}
                      <span className="shrink-0 ml-auto">
                        {formatCreatedAt(item.createdAt)}
                      </span>
                    </div>

                    <div className="mt-2.5 flex items-center gap-2">
                      <button
                        onClick={() => void handleReply(item.id, "approve")}
                        disabled={busy || replyingId !== null}
                        className="px-3 py-1.5 rounded-md text-xs font-medium text-white bg-green-500 hover:bg-green-600 disabled:opacity-50"
                      >
                        {busy
                          ? t("pendingApprovals.processing")
                          : t("chat.inboxReplyApprove")}
                      </button>
                      <button
                        onClick={() => void handleReply(item.id, "deny")}
                        disabled={busy || replyingId !== null}
                        className="px-3 py-1.5 rounded-md text-xs font-medium text-white bg-red-500 hover:bg-red-600 disabled:opacity-50"
                      >
                        {busy
                          ? t("pendingApprovals.processing")
                          : t("chat.inboxReplyReject")}
                      </button>
                    </div>

                    {failed?.id === item.id && (
                      <p className="mt-2 text-xs text-red-600 dark:text-red-400 break-words">
                        {failed.message}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          ))}

          {loading && (
            <div className="flex justify-center py-4">
              <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          )}
        </div>
      </div>
    </>
  );
}
