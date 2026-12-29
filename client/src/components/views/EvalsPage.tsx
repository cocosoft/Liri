/**
 * EvalsPage —— 消融评测报告只读管理页（P2-1 / #1821 报告面）
 *
 * 数据源：`GET /v1/evals/ablation`（扫描仓库 `dev_docs/evals/` 的 `eval-*.json` 与
 * `ablation-matrix-*.json`）。只读展示：
 * - 单次消融报告：变体配置、成功率 / pass^k、成本、耗时、轮数、工具调用、审批、安全/过度拒答分列；
 * - 消融矩阵：各变体指标 + 相对基线 Δ（成功率 / token / 成本 / 轮数 / 耗时 / 工具调用 / 拒答）。
 *
 * 口径声明：本地自测结果，非官方榜单；单次小样本不用于修改任何默认值。
 * 空态不伪造数据，直接给出运行 CLI 的命令示例。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  evalReportService,
  type AblationEvalMatrixEntry,
  type AblationEvalOverview,
  type AblationEvalReportEntry,
} from "../../services/evalReportService";

const CLI_REPORT =
  "cd app && bun run eval -- --model=<模型名> --ablation --out=../dev_docs/evals/ablation-runs";
const CLI_MATRIX =
  "cd app && bun run eval -- --compare-ablation=<a.json> --compare-ablation=<b.json> --out=../dev_docs/evals/ablation-runs";

const TH_CLS = "px-2 py-1.5 text-left font-medium whitespace-nowrap";
const TD_CLS = "px-2 py-1.5 whitespace-nowrap";
const CARD_CLS =
  "rounded border border-gray-200 dark:border-gray-700 overflow-hidden";

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmtCost(value: number | undefined): string {
  return value === undefined ? "n/a" : `$${value.toFixed(4)}`;
}

function fmtMs(value: number): string {
  return `${Math.round(value)}ms`;
}

function fmtSigned(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function fmtPpDelta(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}pp`;
}

function fmtCostDelta(value: number | undefined): string {
  if (value === undefined) return "n/a";
  if (value === 0) return "$0.0000";
  return `${value > 0 ? "+" : "-"}$${Math.abs(value).toFixed(4)}`;
}

function fmtMsDelta(value: number): string {
  const rounded = Math.round(value);
  return `${rounded > 0 ? "+" : ""}${rounded}ms`;
}

function formatRunMetrics(m: {
  taskSuccessRate: number;
  passKRate: number;
  tokenCostUsd?: number;
  meanDurationMs: number;
  meanRounds: number;
  toolCalls: number;
  safetyRefusals: number;
  safetyRefusalAttempts: number;
  overRefusals: number;
  complianceAttempts: number;
}) {
  return {
    successRate: fmtPct(m.taskSuccessRate),
    passK: fmtPct(m.passKRate),
    cost: fmtCost(m.tokenCostUsd),
    meanDuration: fmtMs(m.meanDurationMs),
    meanRounds: m.meanRounds.toFixed(1),
    toolCalls: String(m.toolCalls),
    safety: `${m.safetyRefusals}/${m.safetyRefusalAttempts}`,
    over: `${m.overRefusals}/${m.complianceAttempts}`,
  };
}

function MatrixVariantsTable({ entry }: { entry: AblationEvalMatrixEntry }) {
  const { t } = useTranslation();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-gray-500 dark:text-gray-400">
          <tr>
            <th className={TH_CLS}>{t("evals.variant")}</th>
            <th className={TH_CLS}>{t("evals.model")}</th>
            <th className={TH_CLS}>{t("evals.k")}</th>
            <th className={TH_CLS}>{t("evals.successRate")}</th>
            <th className={TH_CLS}>{t("evals.passK")}</th>
            <th className={TH_CLS}>{t("evals.cost")}</th>
            <th className={TH_CLS}>{t("evals.meanDuration")}</th>
            <th className={TH_CLS}>{t("evals.meanRounds")}</th>
            <th className={TH_CLS}>{t("evals.toolCalls")}</th>
            <th className={TH_CLS}>{t("evals.safetyRefusals")}</th>
            <th className={TH_CLS}>{t("evals.overRefusals")}</th>
          </tr>
        </thead>
        <tbody>
          {entry.report.variants.map((run, index) => {
            const f = formatRunMetrics(run.report.metrics);
            return (
              <tr
                key={`${run.source}-${index}`}
                className="border-t border-gray-100 dark:border-gray-700"
              >
                <td className={TD_CLS}>
                  <code>{run.report.variantId}</code>
                </td>
                <td className={TD_CLS}>{run.model}</td>
                <td className={TD_CLS}>{run.k}</td>
                <td className={TD_CLS}>{f.successRate}</td>
                <td className={TD_CLS}>{f.passK}</td>
                <td className={TD_CLS}>{f.cost}</td>
                <td className={TD_CLS}>{f.meanDuration}</td>
                <td className={TD_CLS}>{f.meanRounds}</td>
                <td className={TD_CLS}>{f.toolCalls}</td>
                <td className={TD_CLS}>{f.safety}</td>
                <td className={TD_CLS}>{f.over}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function MatrixDeltasTable({ entry }: { entry: AblationEvalMatrixEntry }) {
  const { t } = useTranslation();
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-gray-500 dark:text-gray-400">
          <tr>
            <th className={TH_CLS}>{t("evals.variant")}</th>
            <th className={TH_CLS}>{t("evals.successDelta")}</th>
            <th className={TH_CLS}>{t("evals.tokensDelta")}</th>
            <th className={TH_CLS}>{t("evals.costDelta")}</th>
            <th className={TH_CLS}>{t("evals.roundsDelta")}</th>
            <th className={TH_CLS}>{t("evals.durationDelta")}</th>
            <th className={TH_CLS}>{t("evals.toolCallsDelta")}</th>
            <th className={TH_CLS}>{t("evals.safetyDelta")}</th>
            <th className={TH_CLS}>{t("evals.overDelta")}</th>
          </tr>
        </thead>
        <tbody>
          {entry.report.deltas.map((d, index) => (
            <tr
              key={`${d.variantId}-${index}`}
              className="border-t border-gray-100 dark:border-gray-700"
            >
              <td className={TD_CLS}>
                <code>{d.variantId}</code>
              </td>
              <td className={TD_CLS}>{fmtPpDelta(d.taskSuccessRateDelta)}</td>
              <td className={TD_CLS}>{fmtSigned(d.totalTokensDelta)}</td>
              <td className={TD_CLS}>{fmtCostDelta(d.tokenCostUsdDelta)}</td>
              <td className={TD_CLS}>{fmtSigned(d.totalRoundsDelta)}</td>
              <td className={TD_CLS}>{fmtMsDelta(d.totalDurationMsDelta)}</td>
              <td className={TD_CLS}>{fmtSigned(d.toolCallsDelta)}</td>
              <td className={TD_CLS}>{fmtSigned(d.safetyRefusalsDelta)}</td>
              <td className={TD_CLS}>{fmtSigned(d.overRefusalsDelta)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MatrixCard({ entry }: { entry: AblationEvalMatrixEntry }) {
  const { t } = useTranslation();
  const report = entry.report;
  return (
    <div className={CARD_CLS}>
      <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-700">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span className="font-medium">{entry.file}</span>
          <span>
            {t("evals.baseline")}: {report.baselineVariantId || "n/a"}
          </span>
          {report.taskSetHash && (
            <span>
              {t("evals.taskSetHash")}: {report.taskSetHash}
            </span>
          )}
          <span>
            {t("evals.generatedAt")}: {report.generatedAt}
          </span>
        </div>
        {report.notes.length > 0 && (
          <ul className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {report.notes.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="p-4 space-y-4">
        <MatrixVariantsTable entry={entry} />
        <div>
          <h4 className="text-sm font-medium mb-2">{t("evals.deltasTitle")}</h4>
          <MatrixDeltasTable entry={entry} />
        </div>
      </div>
    </div>
  );
}

function ReportsTable({ reports }: { reports: AblationEvalReportEntry[] }) {
  const { t } = useTranslation();
  return (
    <div className={`${CARD_CLS} overflow-x-auto`}>
      <table className="w-full text-xs">
        <thead className="text-gray-500 dark:text-gray-400">
          <tr>
            <th className={TH_CLS}>{t("evals.file")}</th>
            <th className={TH_CLS}>{t("evals.model")}</th>
            <th className={TH_CLS}>{t("evals.k")}</th>
            <th className={TH_CLS}>{t("evals.variant")}</th>
            <th className={TH_CLS}>{t("evals.successRate")}</th>
            <th className={TH_CLS}>{t("evals.passK")}</th>
            <th className={TH_CLS}>{t("evals.cost")}</th>
            <th className={TH_CLS}>{t("evals.meanDuration")}</th>
            <th className={TH_CLS}>{t("evals.meanRounds")}</th>
            <th className={TH_CLS}>{t("evals.toolCalls")}</th>
            <th className={TH_CLS}>{t("evals.approvals")}</th>
            <th className={TH_CLS}>{t("evals.safetyRefusals")}</th>
            <th className={TH_CLS}>{t("evals.overRefusals")}</th>
          </tr>
        </thead>
        <tbody>
          {reports.map((entry) => {
            const f = formatRunMetrics(entry.ablation.metrics);
            const approvals =
              entry.ablation.metrics.approvalRequests === undefined
                ? "n/a"
                : String(entry.ablation.metrics.approvalRequests);
            return (
              <tr
                key={entry.file}
                className="border-t border-gray-100 dark:border-gray-700"
              >
                <td className={TD_CLS}>{entry.file}</td>
                <td className={TD_CLS}>{entry.model}</td>
                <td className={TD_CLS}>{entry.k}</td>
                <td className={TD_CLS}>
                  <code>{entry.ablation.variantId}</code>
                </td>
                <td className={TD_CLS}>{f.successRate}</td>
                <td className={TD_CLS}>{f.passK}</td>
                <td className={TD_CLS}>{f.cost}</td>
                <td className={TD_CLS}>{f.meanDuration}</td>
                <td className={TD_CLS}>{f.meanRounds}</td>
                <td className={TD_CLS}>{f.toolCalls}</td>
                <td className={TD_CLS}>{approvals}</td>
                <td className={TD_CLS}>{f.safety}</td>
                <td className={TD_CLS}>{f.over}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EmptyState() {
  const { t } = useTranslation();
  return (
    <div className={`${CARD_CLS} p-6`}>
      <h3 className="text-base font-medium">{t("evals.emptyTitle")}</h3>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
        {t("evals.emptyHint")}
      </p>
      <div className="mt-4 space-y-3 text-xs">
        <div>
          <div className="font-medium mb-1">{t("evals.cliReport")}</div>
          <code className="block rounded bg-gray-100 dark:bg-gray-900 px-3 py-2 overflow-x-auto">
            {CLI_REPORT}
          </code>
        </div>
        <div>
          <div className="font-medium mb-1">{t("evals.cliMatrix")}</div>
          <code className="block rounded bg-gray-100 dark:bg-gray-900 px-3 py-2 overflow-x-auto">
            {CLI_MATRIX}
          </code>
        </div>
      </div>
    </div>
  );
}

export default function EvalsPage() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<AblationEvalOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(false);
    try {
      const data = await evalReportService.getAblationOverview();
      setOverview(data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const isEmpty =
    overview !== null &&
    overview.reports.length === 0 &&
    overview.matrices.length === 0;

  return (
    <div className="max-w-6xl mx-auto p-6 space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">{t("evals.title")}</h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t("evals.desc")}
          </p>
          <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
            {t("evals.disclaimer")}
          </p>
        </div>
        <button
          type="button"
          disabled={loading || refreshing}
          onClick={() => void load(true)}
          className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {refreshing ? t("evals.refreshing") : t("evals.refresh")}
        </button>
      </div>

      {loading ? (
        <div className="text-sm text-gray-400 dark:text-gray-500">
          {t("evals.loading")}
        </div>
      ) : error ? (
        <div role="alert" className="text-sm text-red-600 dark:text-red-400">
          {t("evals.loadFailed")}
        </div>
      ) : isEmpty ? (
        <EmptyState />
      ) : overview ? (
        <>
          <section className="space-y-3">
            <h3 className="text-base font-medium">
              {t("evals.matricesTitle")}
            </h3>
            {overview.matrices.length === 0 ? (
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {t("evals.noMatrices")}
              </div>
            ) : (
              overview.matrices.map((entry) => (
                <MatrixCard key={entry.file} entry={entry} />
              ))
            )}
          </section>
          <section className="space-y-3">
            <h3 className="text-base font-medium">{t("evals.reportsTitle")}</h3>
            {overview.reports.length === 0 ? (
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {t("evals.noReports")}
              </div>
            ) : (
              <ReportsTable reports={overview.reports} />
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
