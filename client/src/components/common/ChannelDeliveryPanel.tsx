// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ChannelDeliveryPanel — 出站投递可观测面板（出站监视 P2，2026-12-09）
 *
 * 数据源：
 * - GET /v1/channels/deliveries/trace/history（终态轨迹，游标分页）
 * - GET /v1/channels/deliveries/deadletters（失败死信）
 *
 * 只读展示，不提供重投（死信仅存 ≤200 字预览，无可重放的完整内容）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { channelService } from "../../services/channelService";
import { handleClientError } from "../../utils/handleError";
import { createLogger } from "../../utils/logger";
import type {
  DeliveryChannelStats,
  DeliveryDeadLetter,
  DeliveryReplayBlockedReason,
  DeliveryStatsResponse,
  DeliveryTrace,
  DeliveryTraceStatus,
} from "../../types";

const logger = createLogger("ChannelDeliveryPanel");

const DELIVERY_PAGE_SIZE = 50;
const DEAD_LETTER_LIMIT = 100;

type DeliveryView = "traces" | "deadletters";
type DeliveryRange = "1h" | "24h" | "7d";
type StatusFilter = "all" | DeliveryTraceStatus;

const RANGE_MS: Record<DeliveryRange, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

const RANGE_LABEL_KEY: Record<DeliveryRange, string> = {
  "1h": "common.channelTraceRange1h",
  "24h": "common.channelTraceRange24h",
  "7d": "common.deliveryRange7d",
};

const DELIVERY_STATUS_BADGE: Record<DeliveryTraceStatus, string> = {
  success:
    "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300",
  failed: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
};

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

export function ChannelDeliveryPanel() {
  const { t } = useTranslation();
  const [view, setView] = useState<DeliveryView>("traces");
  const [range, setRange] = useState<DeliveryRange>("24h");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [traces, setTraces] = useState<DeliveryTrace[]>([]);
  const [deadLetters, setDeadLetters] = useState<DeliveryDeadLetter[]>([]);
  const [stats, setStats] = useState<DeliveryStatsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const cursorRef = useRef<string | null>(null);

  const load = useCallback(
    async (mode: "reset" | "more") => {
      setLoading(true);
      try {
        const fromMs = Date.now() - RANGE_MS[range];
        if (view === "traces") {
          const resp = await channelService.getDeliveryTraceHistory({
            fromMs,
            status: statusFilter === "all" ? undefined : statusFilter,
            limit: DELIVERY_PAGE_SIZE,
            cursor:
              mode === "more" ? (cursorRef.current ?? undefined) : undefined,
          });
          cursorRef.current = resp.nextCursor;
          setHasMore(Boolean(resp.nextCursor));
          setTraces((prev) =>
            mode === "more" ? [...prev, ...resp.traces] : resp.traces,
          );
          logger.info("出站投递轨迹查询成功", {
            count: resp.traces.length,
            total: resp.total,
            mode,
          });
        } else {
          const resp = await channelService.getDeliveryDeadLetters({
            fromMs,
            limit: DEAD_LETTER_LIMIT,
          });
          cursorRef.current = null;
          setHasMore(false);
          setDeadLetters(resp.deadLetters);
          logger.info("出站死信查询成功", { count: resp.deadLetters.length });
        }
      } catch (error) {
        logger.warn("出站投递查询失败", {
          view,
          range,
          error: String(error),
        });
        handleClientError(error, {
          module: "ChannelDeliveryPanel",
          action: "load",
        });
      } finally {
        setLoading(false);
      }
    },
    [view, range, statusFilter],
  );

  /** 统计条：与列表同时间窗；失败只留痕，不覆盖上次成功数据（观测面不反噬列表） */
  const loadStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const resp = await channelService.getDeliveryStats({
        fromMs: Date.now() - RANGE_MS[range],
      });
      setStats(resp);
    } catch (error) {
      logger.warn("出站统计查询失败", { range, error: String(error) });
    } finally {
      setStatsLoading(false);
    }
  }, [range]);

  useEffect(() => {
    cursorRef.current = null;
    setExpandedId(null);
    void load("reset");
  }, [load]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  /** 重投单条死信；成功后同时刷新列表与统计（失败由服务端给出可读原因） */
  const handleReplay = useCallback(
    async (deliveryId: string) => {
      setReplayingId(deliveryId);
      try {
        await channelService.replayDeliveryDeadLetter(deliveryId);
        logger.info("死信重投成功", { deliveryId });
        await Promise.all([load("reset"), loadStats()]);
      } catch (error) {
        logger.warn("死信重投失败", { deliveryId, error: String(error) });
        handleClientError(error, {
          module: "ChannelDeliveryPanel",
          action: "replay",
        });
      } finally {
        setReplayingId(null);
      }
    },
    [load, loadStats],
  );

  const viewButtons: [DeliveryView, string][] = [
    ["traces", t("common.deliveryTracesTab")],
    ["deadletters", t("common.deliveryDeadlettersTab")],
  ];
  const statusButtons: [StatusFilter, string][] = [
    ["all", t("common.deliveryStatusAll")],
    ["success", t("common.deliveryStatusSuccess")],
    ["failed", t("common.deliveryStatusFailed")],
  ];

  return (
    <div>
      <DeliveryStatsStrip
        stats={stats}
        loading={statsLoading}
        rangeLabel={t(RANGE_LABEL_KEY[range])}
      />
      <div className="flex items-center justify-between mb-1.5 gap-2 flex-wrap">
        <div className="flex gap-1">
          {viewButtons.map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setView(key)}
              className={`text-[11px] px-2 py-0.5 rounded border ${
                view === key
                  ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
                  : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          {(["1h", "24h", "7d"] as DeliveryRange[]).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setRange(value)}
              className={`text-[11px] px-2 py-0.5 rounded border ${
                range === value
                  ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
                  : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
              }`}
            >
              {t(RANGE_LABEL_KEY[value])}
            </button>
          ))}
          {view === "traces" && (
            <div className="flex gap-1 ml-1">
              {statusButtons.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStatusFilter(key)}
                  className={`text-[11px] px-2 py-0.5 rounded ${
                    statusFilter === key
                      ? "bg-gray-200 text-gray-700 dark:bg-gray-600 dark:text-gray-200"
                      : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700/50"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => {
              void load("reset");
              void loadStats();
            }}
            className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            {t("common.refresh")}
          </button>
        </div>
      </div>

      {view === "traces" ? (
        <DeliveryTraceList
          traces={traces}
          loading={loading}
          hasMore={hasMore}
          expandedId={expandedId}
          onToggle={(id) => setExpandedId(expandedId === id ? null : id)}
          onLoadMore={() => void load("more")}
        />
      ) : (
        <DeadLetterList
          deadLetters={deadLetters}
          loading={loading}
          replayingId={replayingId}
          onReplay={handleReplay}
        />
      )}
    </div>
  );
}

/** 渠道统计条：整体失败率 + 分渠道聚合（失败率/平均耗时/死信/最近失败） */
function DeliveryStatsStrip({
  stats,
  loading,
  rangeLabel,
}: {
  stats: DeliveryStatsResponse | null;
  loading: boolean;
  rangeLabel: string;
}) {
  const { t } = useTranslation();
  const overallRate = stats && stats.total > 0 ? stats.failed / stats.total : 0;

  return (
    <div className="mb-2 rounded border border-gray-200 dark:border-gray-700 px-2 py-1.5">
      <div className="flex items-center gap-2 text-[11px] text-gray-500 dark:text-gray-400 flex-wrap">
        <span className="font-medium text-gray-600 dark:text-gray-300">
          {t("common.deliveryStatsTitle")} · {rangeLabel}
        </span>
        {loading ? (
          <span>{t("common.loadingEllipsis")}</span>
        ) : stats && stats.total > 0 ? (
          <>
            <span>
              {t("common.deliveryStatsTotal")}: {stats.total}
            </span>
            <span
              className={
                stats.failed > 0 ? "text-red-500 dark:text-red-400" : undefined
              }
            >
              {t("common.deliveryStatsFailureRate")}:{" "}
              {Math.round(overallRate * 100)}%
            </span>
            <span>
              {t("common.deliveryStatsDeadLetters")}: {stats.deadLetters}
            </span>
          </>
        ) : (
          <span>{t("common.deliveryStatsEmpty")}</span>
        )}
      </div>

      {stats && stats.channels.length > 0 && (
        <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-0.5">
          {stats.channels.map((item) => (
            <ChannelStatsRow key={item.channel} item={item} />
          ))}
        </div>
      )}
    </div>
  );
}

function ChannelStatsRow({ item }: { item: DeliveryChannelStats }) {
  const { t } = useTranslation();
  const rate = Math.round(item.failureRate * 100);
  return (
    <div className="flex items-center gap-2 text-[11px] text-gray-500 dark:text-gray-400 min-w-0">
      <span className="font-medium text-gray-700 dark:text-gray-200 w-20 truncate shrink-0">
        {item.channel}
      </span>
      <span
        className={
          item.failed > 0
            ? "text-red-500 dark:text-red-400 shrink-0"
            : "shrink-0"
        }
      >
        {t("common.deliveryStatsFailureRate")} {rate}%（{item.failed}/
        {item.total}）
      </span>
      <span className="shrink-0">
        {t("common.deliveryStatsAvgMs")} {item.avgDurationMs}ms
      </span>
      <span className="shrink-0">
        {t("common.deliveryStatsDeadLetters")} {item.deadLetters}
      </span>
      {item.lastFailureAtMs !== undefined && (
        <span className="truncate">
          {t("common.deliveryStatsLastFailure")}{" "}
          {formatTime(item.lastFailureAtMs)}
        </span>
      )}
    </div>
  );
}

function DeliveryTraceList({
  traces,
  loading,
  hasMore,
  expandedId,
  onToggle,
  onLoadMore,
}: {
  traces: DeliveryTrace[];
  loading: boolean;
  hasMore: boolean;
  expandedId: string | null;
  onToggle: (id: string) => void;
  onLoadMore: () => void;
}) {
  const { t } = useTranslation();

  if (traces.length === 0) {
    return (
      <div className="text-xs text-gray-400 dark:text-gray-500 py-6 text-center">
        {loading ? t("common.loadingEllipsis") : t("common.deliveryNoTraces")}
      </div>
    );
  }

  return (
    <div>
      <div className="space-y-1 max-h-72 overflow-y-auto">
        {traces.map((trace) => (
          <div key={trace.deliveryId}>
            <button
              type="button"
              onClick={() => onToggle(trace.deliveryId)}
              className="w-full flex items-center gap-2 text-xs py-1.5 px-2 rounded hover:bg-gray-50 dark:hover:bg-gray-700/40 text-left"
            >
              <span className="font-medium text-gray-700 dark:text-gray-200 w-20 truncate">
                {trace.channel}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[11px] shrink-0 ${
                  DELIVERY_STATUS_BADGE[trace.status] ??
                  DELIVERY_STATUS_BADGE.failed
                }`}
              >
                {trace.status === "success"
                  ? t("common.deliveryStatusSuccess")
                  : t("common.deliveryStatusFailed")}
              </span>
              <span className="text-gray-500 dark:text-gray-400 shrink-0">
                {trace.format === trace.actualFormat
                  ? trace.format
                  : `${trace.format} → ${trace.actualFormat}`}
              </span>
              <span className="text-gray-500 dark:text-gray-400 shrink-0">
                {trace.durationMs}ms
              </span>
              <span className="text-gray-400 dark:text-gray-500 truncate max-w-32">
                {trace.chatId || trace.threadId || "-"}
              </span>
              <span className="text-gray-400 dark:text-gray-500 truncate">
                {trace.contentPreview || t("common.emptyContent")}
              </span>
              {trace.error && (
                <span className="text-red-500 dark:text-red-400 truncate max-w-48">
                  {trace.error}
                </span>
              )}
              <span className="ml-auto text-gray-300 dark:text-gray-600 shrink-0">
                {expandedId === trace.deliveryId ? "▲" : "▼"}
              </span>
            </button>

            {expandedId === trace.deliveryId && (
              <div className="mx-2 mb-1.5 p-2 rounded bg-gray-50 dark:bg-gray-900/60 text-[10px] text-gray-500 dark:text-gray-400 space-y-0.5">
                <div className="break-all">deliveryId: {trace.deliveryId}</div>
                <div>
                  {formatTime(trace.startedAtMs)}
                  {trace.ownerKey && (
                    <span className="ml-2">
                      {t("common.deliveryOwner")}: {trace.ownerKey}
                    </span>
                  )}
                </div>
                {trace.fallbackSteps.length > 0 && (
                  <div>
                    {t("common.deliveryFallbacks")}:{" "}
                    {trace.fallbackSteps.join(" → ")}
                  </div>
                )}
                {trace.error && (
                  <div className="text-red-500 dark:text-red-400 break-all">
                    {trace.error}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {hasMore && (
        <div className="text-center mt-1.5">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loading}
            className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40"
          >
            {t("common.deliveryLoadMore")}
          </button>
        </div>
      )}
    </div>
  );
}

const REPLAY_BLOCKED_KEY: Record<DeliveryReplayBlockedReason, string> = {
  no_payload: "common.deliveryReplayNoPayload",
  ambiguous: "common.deliveryReplayAmbiguous",
  tenant_unsupported: "common.deliveryReplayTenant",
  already_replayed: "common.deliveryReplayAlready",
};

function DeadLetterList({
  deadLetters,
  loading,
  replayingId,
  onReplay,
}: {
  deadLetters: DeliveryDeadLetter[];
  loading: boolean;
  replayingId: string | null;
  onReplay: (deliveryId: string) => void;
}) {
  const { t } = useTranslation();

  if (deadLetters.length === 0) {
    return (
      <div className="text-xs text-gray-400 dark:text-gray-500 py-6 text-center">
        {loading
          ? t("common.loadingEllipsis")
          : t("common.deliveryNoDeadLetters")}
      </div>
    );
  }

  return (
    <div className="space-y-1 max-h-72 overflow-y-auto">
      {deadLetters.map((dead) => (
        <div
          key={dead.deliveryId}
          className="text-xs py-1.5 px-2 rounded hover:bg-gray-50 dark:hover:bg-gray-700/40"
        >
          <div className="flex items-center gap-2">
            <span className="font-medium text-gray-700 dark:text-gray-200 w-20 truncate">
              {dead.channel}
            </span>
            <span className="px-1.5 py-0.5 rounded text-[11px] shrink-0 bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">
              {t("common.deliveryStatusFailed")}
            </span>
            <span className="text-gray-500 dark:text-gray-400 truncate max-w-40">
              {t("common.deliveryTarget")}: {dead.target || "-"}
            </span>
            <span className="text-gray-400 dark:text-gray-500 shrink-0">
              {t("common.deliveryAttempts", { count: dead.attempts })}
            </span>
            <span className="text-gray-400 dark:text-gray-500 truncate">
              {dead.contentPreview || t("common.emptyContent")}
            </span>
            <span className="ml-auto flex items-center gap-2 shrink-0">
              <span className="text-gray-400 dark:text-gray-500">
                {formatTime(dead.createdAtMs)}
              </span>
              {dead.replayedAtMs !== undefined ? (
                <span className="px-1.5 py-0.5 rounded bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300">
                  {t("common.deliveryReplayedAt", {
                    time: formatTime(dead.replayedAtMs),
                  })}
                </span>
              ) : dead.replayable ? (
                <button
                  type="button"
                  onClick={() => onReplay(dead.deliveryId)}
                  disabled={replayingId === dead.deliveryId}
                  className="px-1.5 py-0.5 rounded border border-blue-300 text-blue-700 dark:border-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {replayingId === dead.deliveryId
                    ? t("common.deliveryReplaying")
                    : t("common.deliveryReplay")}
                </button>
              ) : (
                <span className="text-gray-400 dark:text-gray-500 text-[10px] max-w-40 truncate">
                  {dead.replayBlockedReason
                    ? t(REPLAY_BLOCKED_KEY[dead.replayBlockedReason])
                    : t("common.deliveryReplayAlready")}
                </span>
              )}
            </span>
          </div>
          {dead.error && (
            <div className="text-red-500 dark:text-red-400 truncate mt-0.5">
              {dead.error}
            </div>
          )}
          {dead.ownerKey && (
            <div className="text-gray-400 dark:text-gray-500 mt-0.5">
              {t("common.deliveryOwner")}: {dead.ownerKey} · {dead.deliveryId}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
