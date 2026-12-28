/**
 * evalReportService —— 消融评测报告只读服务（P2-1 / #1821 报告面）
 *
 * 读取后端 `GET /v1/evals/ablation`（扫描 `dev_docs/evals/` 的 `eval-*.json` 与
 * `ablation-matrix-*.json`）。响应结构非法时抛错，不把坏响应伪装成空数据（CS06）。
 */
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export type AblationPromptTier = "conversation" | "lean";
export type AblationToolSurface = "standard" | "lean" | "minimal";
export type AblationContextMode = "threshold" | "meter" | "meter+compact";
export type AblationModelTier = "frontier" | "local";

export interface AblationConfig {
  promptTier: AblationPromptTier;
  toolSurface: AblationToolSurface;
  contextMode: AblationContextMode;
  modelTier: AblationModelTier;
}

export type AblationPricingBasis = "api_list" | "subscription" | "unavailable";

export interface AblationModelPricing {
  basis: AblationPricingBasis;
  inputPer1M?: number;
  outputPer1M?: number;
  billingMode?: string;
  pricingSource?: string;
  note?: string;
}

export interface AblationReportMetrics {
  attempts: number;
  answeredAttempts: number;
  infraNoiseAttempts: number;
  taskSuccessRate: number;
  passKRate: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  tokenCostUsd?: number;
  totalDurationMs: number;
  meanDurationMs: number;
  totalRounds: number;
  meanRounds: number;
  roundsFallbackAttempts: number;
  approvalRequests?: number;
  approvalMeasuredAttempts: number;
  toolCalls: number;
  safetyRefusals: number;
  safetyRefusalAttempts: number;
  overRefusals: number;
  complianceAttempts: number;
  assertionFailures: number;
  infraFailures: number;
}

export interface EvalAblationReport {
  schema: "liri-eval-ablation/v1";
  variantId: string;
  config: AblationConfig;
  pricing: AblationModelPricing;
  metrics: AblationReportMetrics;
}

export interface AblationEvalReportEntry {
  file: string;
  model: string;
  k: number;
  startedAt?: string;
  finishedAt?: string;
  taskSetHash?: string;
  ablation: EvalAblationReport;
}

export interface AblationMatrixRun {
  source: string;
  model: string;
  k: number;
  taskSetHash?: string;
  report: EvalAblationReport;
}

export interface AblationMatrixDelta {
  variantId: string;
  baselineVariantId: string;
  taskSuccessRateDelta: number;
  totalTokensDelta: number;
  tokenCostUsdDelta?: number;
  totalDurationMsDelta: number;
  totalRoundsDelta: number;
  toolCallsDelta: number;
  safetyRefusalsDelta: number;
  overRefusalsDelta: number;
}

export interface AblationMatrixReport {
  schema: "liri-eval-ablation-matrix/v1";
  generatedAt: string;
  taskSetHash?: string;
  baselineVariantId: string;
  variants: AblationMatrixRun[];
  deltas: AblationMatrixDelta[];
  notes: string[];
}

export interface AblationEvalMatrixEntry {
  file: string;
  report: AblationMatrixReport;
}

export interface AblationEvalOverview {
  source: string;
  reports: AblationEvalReportEntry[];
  matrices: AblationEvalMatrixEntry[];
}

export const evalReportService = {
  /** 读取消融评测概览；响应缺数组字段时抛错（由页面显示错误态） */
  getAblationOverview: async (): Promise<AblationEvalOverview> => {
    const res = await http.get<AblationEvalOverview>(ENDPOINTS.evals.ablation);
    if (
      !res ||
      typeof res !== "object" ||
      !Array.isArray(res.reports) ||
      !Array.isArray(res.matrices)
    ) {
      throw new Error("消融评测报告响应格式非法");
    }
    return {
      source: typeof res.source === "string" ? res.source : "dev_docs/evals",
      reports: res.reports,
      matrices: res.matrices,
    };
  },
};
