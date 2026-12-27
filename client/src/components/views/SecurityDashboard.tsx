import { Fragment, useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { useConfigStore } from "../../stores/configStore";
import { currentLocale } from "../../utils/format";
import { handleClientError } from "@/utils/handleError";
import {
  securityService,
  type AuditLogEvent,
  type SecurityStatus,
} from "../../services/securityService";
import { useToastStore } from "../../stores/toastStore";
// PR-3c（2026-10-23）：自动放行来源徽标（沙箱豁免 / 会话自动 / 全局信任）
import {
  APPROVAL_RULES,
  APPROVAL_RULE_LABELS,
  approvalRuleOf,
  countApprovalRules,
} from "../../utils/approvalRuleLabel";

/**
 * 安全仪表盘
 * P3-04: 显示安全状态、审计事件摘要和规则风险分布
 */

/**
 * PR-3c（2026-10-23）：自动放行来源徽标 —— 映射与判定在 `utils/approvalRuleLabel`
 * （单独成模块以便 vitest 单测；数据来自后端 `matchedRules`）。
 */

const VALID_AUDIT_DECISIONS = new Set([
  "pending",
  "approved",
  "rejected",
  "auto_allowed",
  "auto_denied",
  "timeout_denied",
]);
const VALID_AUDIT_RISKS = new Set([
  "critical",
  "high",
  "medium",
  "low",
  "none",
]);

function toIsoBoundary(value: string, endOfDay: boolean): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toISOString();
}

function SecurityDashboard() {
  const { t } = useTranslation();
  const { config } = useConfigStore();
  const isDark = config.theme === "dark";
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** PR-3c：近 N 条「自动放行」事件的来源分布 */
  const [approvalBreakdown, setApprovalBreakdown] = useState<{
    total: number;
    byRule: Record<string, number>;
  } | null>(null);
  /** PR-3c：最近事件按「自动放行来源」筛选（`all` = 不筛选） */
  const [ruleFilter, setRuleFilter] = useState<string>("all");

  // 审计日志浏览器（T1-7）
  const addToast = useToastStore((s) => s.addToast);
  const [auditEvents, setAuditEvents] = useState<AuditLogEvent[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const setAuditParams = useCallback(
    (updates: Record<string, string | null>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(updates)) {
            if (value) next.set(key, value);
            else next.delete(key);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const auditSearch = searchParams.get("auditSearch") || "";
  const auditDecisionParam = searchParams.get("auditDecision") || "";
  const auditDecision = VALID_AUDIT_DECISIONS.has(auditDecisionParam)
    ? auditDecisionParam
    : "all";
  const auditRiskParam = searchParams.get("auditRisk") || "";
  const auditRisk = VALID_AUDIT_RISKS.has(auditRiskParam)
    ? auditRiskParam
    : "all";
  const auditFrom = searchParams.get("auditFrom") || "";
  const auditTo = searchParams.get("auditTo") || "";
  const auditOffset = (() => {
    const raw = searchParams.get("auditOffset");
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  })();
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);
  const [auditExporting, setAuditExporting] = useState(false);
  const [auditReload, setAuditReload] = useState(0);
  const auditSeqRef = useRef(0);
  const AUDIT_PAGE_SIZE = 20;
  const AUDIT_EXPORT_PAGE_SIZE = 500;
  const AUDIT_EXPORT_MAX_PAGES = 20;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const events = await securityService.getAuditLogs({
          decision: "auto_allowed",
          limit: 200,
        });
        if (!cancelled) {
          setApprovalBreakdown(
            countApprovalRules(events as Array<{ matchedRules?: string[] }>),
          );
        }
      } catch (err) {
        // 审计不可用不影响仪表盘主视图，但记录客户端错误
        handleClientError(err, {
          module: "components:securityDashboard",
          action: "loadApprovalBreakdown",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await securityService.getDashboard();
      // 去重：后端可能返回重复 ID 的事件
      if (data.recentEvents.length > 0) {
        const seen = new Set<string>();
        data.recentEvents = data.recentEvents.filter((e) => {
          if (seen.has(e.id)) return false;
          seen.add(e.id);
          return true;
        });
      }
      setStatus(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatus(null);
      setError(message);
      handleClientError(err, {
        module: "components:securityDashboard",
        action: "loadStatus",
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    let cancelled = false;
    const seq = ++auditSeqRef.current;
    setAuditLoading(true);
    setAuditError(null);
    const timer = setTimeout(() => {
      const fromIso = toIsoBoundary(auditFrom, false);
      const toIso = toIsoBoundary(auditTo, true);
      securityService
        .getAuditLogsPage({
          search: auditSearch.trim() || undefined,
          decision: auditDecision === "all" ? undefined : auditDecision,
          riskLevel: auditRisk === "all" ? undefined : auditRisk,
          from: fromIso,
          to: toIso,
          limit: AUDIT_PAGE_SIZE,
          offset: auditOffset,
        })
        .then((result) => {
          if (cancelled || seq !== auditSeqRef.current) return;
          const events = Array.isArray(result?.events) ? result.events : [];
          setAuditEvents(events);
          setAuditTotal(
            typeof result?.total === "number" ? result.total : events.length,
          );
        })
        .catch((err: unknown) => {
          if (cancelled || seq !== auditSeqRef.current) return;
          setAuditEvents([]);
          setAuditTotal(0);
          setAuditError(err instanceof Error ? err.message : String(err));
          handleClientError(err, {
            module: "components:securityDashboard",
            action: "loadAuditLogs",
          });
        })
        .finally(() => {
          if (!cancelled && seq === auditSeqRef.current) {
            setAuditLoading(false);
          }
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    auditSearch,
    auditDecision,
    auditRisk,
    auditFrom,
    auditTo,
    auditOffset,
    auditReload,
  ]);

  const auditFilterParams = () => ({
    search: auditSearch.trim() || undefined,
    decision: auditDecision === "all" ? undefined : auditDecision,
    riskLevel: auditRisk === "all" ? undefined : auditRisk,
    from: toIsoBoundary(auditFrom, false),
    to: toIsoBoundary(auditTo, true),
  });

  const handleExportAuditLogs = async () => {
    if (auditExporting) return;
    setAuditExporting(true);
    try {
      const filters = auditFilterParams();
      const events: AuditLogEvent[] = [];
      let total = 0;
      let pageCount = 0;
      while (pageCount < AUDIT_EXPORT_MAX_PAGES) {
        const result = await securityService.getAuditLogsPage({
          ...filters,
          limit: AUDIT_EXPORT_PAGE_SIZE,
          offset: events.length,
        });
        const pageEvents = Array.isArray(result.events) ? result.events : [];
        events.push(...pageEvents);
        total = typeof result.total === "number" ? result.total : events.length;
        pageCount += 1;
        if (pageEvents.length === 0 || events.length >= total) break;
      }
      const payload = {
        exportedAt: new Date().toISOString(),
        events,
        total,
        truncated: events.length < total,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `security-audit-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      addToast("success", t("security.auditExportSuccess"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      handleClientError(err, {
        module: "components:securityDashboard",
        action: "exportAuditLogs",
      });
      addToast("error", t("security.auditLoadFailed"), message);
    } finally {
      setAuditExporting(false);
    }
  };

  const bgCard = isDark
    ? "bg-gray-800 border-gray-700"
    : "bg-white border-gray-200";
  const textPrimary = isDark ? "text-gray-100" : "text-gray-900";
  const textSecondary = isDark ? "text-gray-400" : "text-gray-500";
  const badgeCritical =
    "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200";
  const badgeHigh =
    "bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200";
  const badgeMedium =
    "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200";

  /** 获取风险等级对应的 badge 样式 */
  function riskBadgeClass(level: string): string {
    switch (level) {
      case "critical":
        return badgeCritical;
      case "high":
        return badgeHigh;
      case "medium":
        return badgeMedium;
      default:
        return "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200";
    }
  }

  /** 获取决策对应的中文描述 */
  function decisionLabel(decision: string): string {
    const map: Record<string, string> = {
      pending: "security.decisionPending",
      approved: "security.decisionApproved",
      rejected: "security.decisionRejected",
      auto_allowed: "security.decisionAutoAllowed",
      auto_denied: "security.decisionAutoDenied",
      timeout_denied: "security.decisionTimeoutDenied",
    };
    const key = map[decision];
    return key ? t(key) : decision;
  }

  /** 获取风险等级对应的中文描述（未知取值回退原样，不臆造文案） */
  function riskLevelLabel(level: string): string {
    const map: Record<string, string> = {
      critical: "security.critical",
      high: "security.high",
      medium: "security.medium",
      low: "security.low",
      none: "security.none",
    };
    const key = map[level];
    return key ? t(key) : level;
  }

  // 2-4：趋势柱状图比例基准（每日事件总数最大值）
  const trendTotals = (status?.trend ?? []).map((d) =>
    Object.values(d.counts).reduce((a, b) => a + b, 0),
  );
  const maxTrendTotal = Math.max(0, ...trendTotals);

  /** PR-3c：最近事件按「自动放行来源」筛选（`all` = 不筛选；无来源的事件只在 all 下出现） */
  const filteredEvents = (status?.recentEvents ?? []).filter((event) =>
    ruleFilter === "all"
      ? true
      : approvalRuleOf(event.matchedRules)?.rule === ruleFilter,
  );

  return (
    <div className={`p-6 ${isDark ? "bg-gray-900" : "bg-gray-50"}`}>
      {/* 加载状态 */}
      {loading && (
        <div
          className={`p-6 ${bgCard} border rounded-lg ${textSecondary} text-center`}
        >
          {t("common.loading")}
        </div>
      )}

      {/* 错误状态：与“未激活空态”区分，提供重试 */}
      {!loading && error && (
        <div
          className={`p-6 ${bgCard} border rounded-lg text-center space-y-3`}
        >
          <p
            className={`text-sm break-all ${isDark ? "text-red-400" : "text-red-600"}`}
          >
            {error}
          </p>
          <button
            onClick={() => void loadStatus()}
            className={`px-3 py-1.5 text-sm rounded-lg border ${isDark ? "border-gray-600 text-gray-200 hover:bg-gray-700" : "border-gray-300 text-gray-700 hover:bg-gray-50"}`}
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      {/* 空状态 */}
      {!loading && !error && (!status || status.auditEventCount === 0) && (
        <div
          className={`p-6 ${bgCard} border rounded-lg ${textSecondary} text-center`}
        >
          {t("security.dashboardInactive")}
        </div>
      )}

      {/* 状态概览卡片 */}
      {status && status.auditEventCount > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
          <div className={`p-4 ${bgCard} border rounded-lg`}>
            <div className={`text-sm ${textSecondary}`}>
              {t("security.ruleCount")}
            </div>
            <div className={`text-2xl font-bold mt-1 ${textPrimary}`}>
              {status.totalRules}
            </div>
          </div>
          <div className={`p-4 ${bgCard} border rounded-lg`}>
            <div className={`text-sm ${textSecondary}`}>
              {t("security.riskDistribution")}
            </div>
            <div className="mt-2 space-y-1">
              {Object.entries(status.riskDistribution).map(([level, count]) => (
                <div key={level} className="flex items-center justify-between">
                  <span
                    className={`text-xs px-1.5 py-0.5 rounded ${riskBadgeClass(level)}`}
                  >
                    {riskLevelLabel(level)}
                  </span>
                  <span className={`text-sm font-medium ${textPrimary}`}>
                    {count}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className={`p-4 ${bgCard} border rounded-lg`}>
            <div className={`text-sm ${textSecondary}`}>
              {t("security.decisionDistribution")}
            </div>
            <div className="mt-2 space-y-1">
              {Object.entries(status.decisionDistribution).map(
                ([decision, count]) => (
                  <div
                    key={decision}
                    className="flex items-center justify-between"
                  >
                    <span className={`text-xs ${textSecondary}`}>
                      {decisionLabel(decision)}
                    </span>
                    <span className={`text-sm font-medium ${textPrimary}`}>
                      {count}
                    </span>
                  </div>
                ),
              )}
            </div>
          </div>
        </div>
      )}

      {/* 权限拒绝监测（DenialTracker 指标） */}
      {status?.denialStats && status.denialStats.totalDenials > 0 && (
        <div className={`${bgCard} border rounded-lg mb-6`}>
          <div
            className={`px-4 py-3 border-b ${isDark ? "border-gray-700" : "border-gray-200"}`}
          >
            <h2 className={`text-sm font-semibold ${textPrimary}`}>
              {t("security.denialMonitor")}
            </h2>
          </div>
          <div className="p-4 grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <div className={`text-sm ${textSecondary}`}>
                {t("security.totalDenials")}
              </div>
              <div className={`text-2xl font-bold mt-1 ${textPrimary}`}>
                {status.denialStats.totalDenials}
              </div>
            </div>
            <div>
              <div className={`text-sm ${textSecondary}`}>
                {t("security.consecutiveDenials")}
              </div>
              <div className={`text-2xl font-bold mt-1 ${textPrimary}`}>
                {status.denialStats.consecutiveDenials}
              </div>
            </div>
            <div>
              <div className={`text-sm ${textSecondary}`}>
                {t("security.denialRate")}
              </div>
              <div className={`text-2xl font-bold mt-1 ${textPrimary}`}>
                {(status.denialStats.averageDenialRate * 100).toFixed(1)}%
              </div>
            </div>
            <div>
              <div className={`text-sm ${textSecondary}`}>
                {t("security.topDeniedTools")}
              </div>
              <div className="mt-1 space-y-1">
                {status.denialStats.topDeniedTools.map((tool) => (
                  <div
                    key={tool.tool}
                    className="flex items-center justify-between text-xs"
                  >
                    <span className="font-mono">{tool.tool}</span>
                    <span className={`font-medium ${textPrimary}`}>
                      {t("security.timesCount", { count: tool.count })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          {status.denialStats.suggestion && (
            <div
              className={`px-4 py-2 border-t text-xs ${badgeMedium} ${isDark ? "border-gray-700" : "border-gray-200"}`}
            >
              {status.denialStats.suggestion}
            </div>
          )}
        </div>
      )}

      {/* 2-4：近 7 日决策趋势 + 越权拦截类别 Top */}
      {(status?.trend && status.trend.length > 0) ||
      (status?.topBlockKinds && status.topBlockKinds.length > 0) ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
          {status.trend && status.trend.length > 0 && (
            <div className={`${bgCard} border rounded-lg`}>
              <div
                className={`px-4 py-3 border-b ${isDark ? "border-gray-700" : "border-gray-200"}`}
              >
                <h2 className={`text-sm font-semibold ${textPrimary}`}>
                  {t("security.trend7d")}
                </h2>
              </div>
              <div className="p-4 space-y-2">
                {status.trend.map((d) => {
                  const total = Object.values(d.counts).reduce(
                    (a, b) => a + b,
                    0,
                  );
                  const parts = Object.entries(d.counts)
                    .filter(([, v]) => v > 0)
                    .map(([k, v]) => `${decisionLabel(k)} ${v}`);
                  return (
                    // F-01（2026-10-28）：图例改两行 —— 原实现把「日期 + 柱 + 图例」挤在一行，
                    // 图例被固定 `w-28`（112px）+ `truncate` 硬切（实测 scrollWidth 238），
                    // 只能读到「pending 454 · 自…」。现图例独占第二行、可换行，不再截断。
                    <div key={d.date} className="space-y-1 text-xs">
                      <div className="flex items-center gap-3">
                        <span className={`w-16 shrink-0 ${textSecondary}`}>
                          {d.date.slice(5)}
                        </span>
                        <div
                          className={`flex-1 h-2 rounded overflow-hidden ${isDark ? "bg-gray-700" : "bg-gray-200"}`}
                        >
                          <div
                            className="h-full bg-blue-500"
                            style={{
                              width: `${maxTrendTotal > 0 ? (total / maxTrendTotal) * 100 : 0}%`,
                            }}
                          />
                        </div>
                      </div>
                      <div
                        className={`pl-[76px] break-words leading-snug ${textPrimary}`}
                        title={parts.join(" · ")}
                      >
                        {parts.join(" · ") || t("security.noEvents")}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {status.topBlockKinds && status.topBlockKinds.length > 0 && (
            <div className={`${bgCard} border rounded-lg`}>
              <div
                className={`px-4 py-3 border-b ${isDark ? "border-gray-700" : "border-gray-200"}`}
              >
                <h2 className={`text-sm font-semibold ${textPrimary}`}>
                  {t("security.topBlockKinds")}
                </h2>
              </div>
              <div className="p-4 space-y-1">
                {status.topBlockKinds.map((b) => (
                  <div
                    key={b.kind}
                    className="flex items-center justify-between text-sm"
                  >
                    <span className="font-mono text-xs">{b.kind}</span>
                    <span className={`font-medium ${textPrimary}`}>
                      {t("security.timesCount", { count: b.count })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* PR-3c：自动放行来源分布（近端审计，最多 200 条） */}
      {approvalBreakdown && approvalBreakdown.total > 0 && (
        <div className={`${bgCard} border rounded-lg p-4`}>
          <div className="flex items-center justify-between mb-2">
            <h2 className={`text-sm font-semibold ${textPrimary}`}>
              {t("security.approvalBreakdown")}
            </h2>
            <span className={`text-xs ${textSecondary}`}>
              {t("security.approvalBreakdownTotal", {
                count: approvalBreakdown.total,
              })}
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {APPROVAL_RULES.map((rule) => (
              <span
                key={rule}
                className={`text-xs px-2 py-0.5 rounded ${isDark ? "bg-emerald-900/40 text-emerald-300" : "bg-emerald-50 text-emerald-700"}`}
              >
                {t(APPROVAL_RULE_LABELS[rule])}：
                {approvalBreakdown.byRule[rule] ?? 0}
              </span>
            ))}
          </div>
          <p className={`text-xs mt-2 ${textSecondary}`}>
            {t("security.approvalBreakdownHint")}
          </p>
        </div>
      )}

      {/* 最近审计事件 */}
      {status && status.recentEvents.length > 0 && (
        <div className={`${bgCard} border rounded-lg overflow-hidden`}>
          <div
            className={`px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2 ${isDark ? "border-gray-700" : "border-gray-200"}`}
          >
            <h2 className={`text-sm font-semibold ${textPrimary}`}>
              {t("security.recentEvents")}
            </h2>
            {/* PR-3c：按「自动放行来源」筛选最近事件 */}
            <div className="flex flex-wrap gap-1">
              {["all", ...APPROVAL_RULES].map((rule) => (
                <button
                  key={rule}
                  onClick={() => setRuleFilter(rule)}
                  className={`text-xs px-2 py-0.5 rounded border transition-colors ${
                    ruleFilter === rule
                      ? isDark
                        ? "bg-emerald-900/40 border-emerald-600 text-emerald-300"
                        : "bg-emerald-50 border-emerald-500 text-emerald-700"
                      : isDark
                        ? "border-gray-600 text-gray-300 hover:border-gray-500"
                        : "border-gray-300 text-gray-700 hover:border-gray-400"
                  }`}
                >
                  {rule === "all"
                    ? t("security.ruleFilterAll")
                    : t(APPROVAL_RULE_LABELS[rule])}
                </button>
              ))}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className={`w-full text-sm ${textPrimary}`}>
              <thead className={isDark ? "bg-gray-700" : "bg-gray-50"}>
                <tr>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colTime")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colCommand")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colDecision")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colRisk")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {filteredEvents.length === 0 && (
                  <tr>
                    <td
                      colSpan={4}
                      className={`px-4 py-3 text-xs ${textSecondary}`}
                    >
                      {t("security.ruleFilterEmpty")}
                    </td>
                  </tr>
                )}
                {filteredEvents.map((event) => (
                  <tr
                    key={event.id}
                    className="hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    <td className="px-4 py-2 whitespace-nowrap text-xs">
                      {new Date(event.timestamp).toLocaleString(
                        currentLocale(),
                      )}
                    </td>
                    <td className="px-4 py-2 max-w-md text-xs">
                      <div className="flex items-center gap-2">
                        {/* PR-3c：自动放行来源徽标（沙箱豁免 / 会话自动 / 全局信任） */}
                        {(() => {
                          const rule = approvalRuleOf(event.matchedRules);
                          if (!rule) return null;
                          return (
                            <span
                              className={`shrink-0 px-1.5 py-0.5 rounded ${isDark ? "bg-emerald-900/40 text-emerald-300" : "bg-emerald-50 text-emerald-700"}`}
                              title={rule.rule}
                            >
                              {t(rule.labelKey)}
                            </span>
                          );
                        })()}
                        <span className="truncate font-mono">
                          {event.truncatedResult}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span
                        className={`text-xs px-1.5 py-0.5 rounded ${riskBadgeClass(event.riskLevel)}`}
                      >
                        {decisionLabel(event.decision)}
                      </span>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span
                        className={`text-xs px-1.5 py-0.5 rounded ${riskBadgeClass(event.riskLevel)}`}
                      >
                        {riskLevelLabel(event.riskLevel)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* T1-7 审计日志浏览器 */}
      <div className={`${bgCard} border rounded-lg overflow-hidden mt-6`}>
        <div
          className={`px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2 ${isDark ? "border-gray-700" : "border-gray-200"}`}
        >
          <h2 className={`text-sm font-semibold ${textPrimary}`}>
            {t("security.auditLogsTitle")}
          </h2>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setAuditReload((value) => value + 1)}
              disabled={auditLoading}
              className={`px-2 py-1 text-xs rounded-lg border disabled:opacity-50 ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
            >
              {t("security.auditRefresh")}
            </button>
            <button
              onClick={() => void handleExportAuditLogs()}
              disabled={auditExporting || auditLoading}
              className={`px-2 py-1 text-xs rounded-lg border disabled:opacity-50 ${isDark ? "border-gray-600 text-gray-300 hover:bg-gray-700" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
            >
              {auditExporting
                ? t("security.auditExporting")
                : t("security.auditExport")}
            </button>
          </div>
        </div>

        <div
          className={`p-3 border-b flex flex-wrap items-center gap-2 ${isDark ? "border-gray-700" : "border-gray-200"}`}
        >
          <input
            type="text"
            value={auditSearch}
            onChange={(e) =>
              setAuditParams({
                auditSearch: e.target.value || null,
                auditOffset: null,
              })
            }
            placeholder={t("security.auditSearchPlaceholder")}
            className={`flex-1 min-w-[160px] px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200 placeholder-gray-500" : "bg-white border-gray-300 text-gray-700 placeholder-gray-400"}`}
          />
          <select
            value={auditDecision}
            onChange={(e) =>
              setAuditParams({
                auditDecision: e.target.value === "all" ? null : e.target.value,
                auditOffset: null,
              })
            }
            className={`px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
          >
            <option value="all">{t("security.auditAllDecisions")}</option>
            {[
              "pending",
              "approved",
              "rejected",
              "auto_allowed",
              "auto_denied",
              "timeout_denied",
            ].map((decision) => (
              <option key={decision} value={decision}>
                {decisionLabel(decision)}
              </option>
            ))}
          </select>
          <select
            value={auditRisk}
            onChange={(e) =>
              setAuditParams({
                auditRisk: e.target.value === "all" ? null : e.target.value,
                auditOffset: null,
              })
            }
            className={`px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
          >
            <option value="all">{t("security.auditAllRisks")}</option>
            {["critical", "high", "medium", "low", "none"].map((risk) => (
              <option key={risk} value={risk}>
                {riskLevelLabel(risk)}
              </option>
            ))}
          </select>
          <label className={`text-xs ${textSecondary}`}>
            {t("security.auditFrom")}
            <input
              type="date"
              value={auditFrom}
              onChange={(e) =>
                setAuditParams({
                  auditFrom: e.target.value || null,
                  auditOffset: null,
                })
              }
              className={`ml-1 px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
            />
          </label>
          <label className={`text-xs ${textSecondary}`}>
            {t("security.auditTo")}
            <input
              type="date"
              value={auditTo}
              onChange={(e) =>
                setAuditParams({
                  auditTo: e.target.value || null,
                  auditOffset: null,
                })
              }
              className={`ml-1 px-2 py-1.5 text-xs rounded-lg border ${isDark ? "bg-gray-700 border-gray-600 text-gray-200" : "bg-white border-gray-300 text-gray-700"}`}
            />
          </label>
        </div>

        {auditError && (
          <div
            className={`px-4 py-3 text-xs ${isDark ? "text-red-400" : "text-red-600"}`}
          >
            {t("security.auditLoadFailed")}: {auditError}
          </div>
        )}

        {auditLoading ? (
          <div className={`p-6 text-center text-xs ${textSecondary}`}>
            {t("common.loading")}
          </div>
        ) : auditEvents.length === 0 ? (
          <div className={`p-6 text-center text-xs ${textSecondary}`}>
            {t("security.auditEmpty")}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className={`w-full text-sm ${textPrimary}`}>
              <thead className={isDark ? "bg-gray-700" : "bg-gray-50"}>
                <tr>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colTime")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colDecision")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colRisk")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.colCommand")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.auditColSession")}
                  </th>
                  <th className="px-4 py-2 text-left font-medium">
                    {t("security.auditColRules")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {auditEvents.map((event, index) => {
                  const rowKey = `${event.timestamp}-${index}`;
                  const expanded = expandedAuditId === rowKey;
                  return (
                    <Fragment key={rowKey}>
                      <tr
                        onClick={() =>
                          setExpandedAuditId(expanded ? null : rowKey)
                        }
                        className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700"
                      >
                        <td className="px-4 py-2 whitespace-nowrap text-xs">
                          {new Date(event.timestamp).toLocaleString(
                            currentLocale(),
                          )}
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap">
                          <span
                            className={`text-xs px-1.5 py-0.5 rounded ${riskBadgeClass(event.riskLevel)}`}
                          >
                            {decisionLabel(event.decision)}
                          </span>
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap">
                          <span
                            className={`text-xs px-1.5 py-0.5 rounded ${riskBadgeClass(event.riskLevel)}`}
                          >
                            {riskLevelLabel(event.riskLevel)}
                          </span>
                        </td>
                        <td className="px-4 py-2 max-w-md text-xs font-mono truncate">
                          {event.truncatedResult || event.command}
                        </td>
                        <td className="px-4 py-2 text-xs font-mono">
                          {event.sessionContext?.sessionId || "-"}
                        </td>
                        <td className="px-4 py-2 text-xs">
                          {(event.matchedRules ?? []).join(", ") || "-"}
                        </td>
                      </tr>
                      {expanded && (
                        <tr>
                          <td colSpan={6} className="px-4 py-3">
                            <pre
                              className={`p-3 rounded text-xs overflow-auto max-h-64 ${isDark ? "bg-gray-900 text-gray-300" : "bg-gray-100 text-gray-700"}`}
                            >
                              {JSON.stringify(event, null, 2)}
                            </pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div
          className={`px-4 py-2 border-t flex flex-wrap items-center justify-between gap-2 text-xs ${isDark ? "border-gray-700" : "border-gray-200"} ${textSecondary}`}
        >
          <span>
            {t("security.auditPageInfo", {
              from: auditTotal === 0 ? 0 : auditOffset + 1,
              to: auditOffset + auditEvents.length,
              total: auditTotal,
            })}
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() =>
                setAuditParams({
                  auditOffset:
                    auditOffset - 20 > 0 ? String(auditOffset - 20) : null,
                })
              }
              disabled={auditOffset <= 0 || auditLoading}
              className={`px-2 py-1 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
            >
              {t("security.auditPrev")}
            </button>
            <button
              onClick={() =>
                setAuditParams({ auditOffset: String(auditOffset + 20) })
              }
              disabled={
                auditOffset + auditEvents.length >= auditTotal || auditLoading
              }
              className={`px-2 py-1 rounded border disabled:opacity-40 ${isDark ? "border-gray-600 hover:bg-gray-700" : "border-gray-300 hover:bg-gray-50"}`}
            >
              {t("security.auditNext")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default SecurityDashboard;
