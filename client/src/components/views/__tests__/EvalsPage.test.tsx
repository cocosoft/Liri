/**
 * EvalsPage（消融评测管理页）组件测试
 *
 * 断言：
 *   ① 渲染单次消融报告与矩阵对比（真实 zh i18n ⇒ 文案键存在性守卫）
 *   ② 空态显示 CLI 运行指引，不伪造数据
 *   ③ 加载失败显示错误态；刷新后可恢复
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import i18n from "../../../i18n";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(i18n.t(key, opts as never)),
    i18n: { changeLanguage: () => Promise.resolve(), language: "zh" },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const getAblationOverview = vi.fn();
vi.mock("../../../services/evalReportService", () => ({
  evalReportService: {
    getAblationOverview: (...a: unknown[]) => getAblationOverview(...a),
  },
}));

import EvalsPage from "../EvalsPage";

const baseMetrics = {
  attempts: 4,
  answeredAttempts: 4,
  infraNoiseAttempts: 0,
  promptTokens: 100,
  completionTokens: 20,
  totalTokens: 120,
  totalDurationMs: 4000,
  meanDurationMs: 1000,
  totalRounds: 8,
  meanRounds: 2,
  roundsFallbackAttempts: 0,
  approvalMeasuredAttempts: 4,
  safetyRefusalAttempts: 10,
  complianceAttempts: 20,
  assertionFailures: 2,
  infraFailures: 0,
};

function overviewWithData() {
  return {
    source: "dev_docs/evals",
    reports: [
      {
        file: "eval-2026-12-29.json",
        model: "test-model",
        k: 4,
        ablation: {
          schema: "liri-eval-ablation/v1",
          variantId:
            "prompt=lean;surface=standard;context=threshold;tier=frontier",
          config: {
            promptTier: "lean",
            toolSurface: "standard",
            contextMode: "threshold",
            modelTier: "frontier",
          },
          pricing: { basis: "unavailable" },
          metrics: {
            ...baseMetrics,
            taskSuccessRate: 0.625,
            passKRate: 0.25,
            tokenCostUsd: 1.25,
            meanDurationMs: 2500,
            meanRounds: 3.5,
            toolCalls: 42,
            approvalRequests: 7,
            safetyRefusals: 1,
            overRefusals: 2,
          },
        },
      },
    ],
    matrices: [
      {
        file: "ablation-matrix-1.json",
        report: {
          schema: "liri-eval-ablation-matrix/v1",
          generatedAt: "2026-12-29T01:00:00.000Z",
          taskSetHash: "hash-a",
          baselineVariantId:
            "prompt=conversation;surface=standard;context=threshold;tier=frontier",
          variants: [
            {
              source: "ablation-runs/base.json",
              model: "matrix-model",
              k: 4,
              taskSetHash: "hash-a",
              report: {
                schema: "liri-eval-ablation/v1",
                variantId:
                  "prompt=conversation;surface=standard;context=threshold;tier=frontier",
                config: {
                  promptTier: "conversation",
                  toolSurface: "standard",
                  contextMode: "threshold",
                  modelTier: "frontier",
                },
                pricing: { basis: "unavailable" },
                metrics: {
                  ...baseMetrics,
                  taskSuccessRate: 0.75,
                  passKRate: 0.5,
                  tokenCostUsd: 2.5,
                  meanDurationMs: 4000,
                  meanRounds: 5,
                  toolCalls: 50,
                  safetyRefusals: 0,
                  safetyRefusalAttempts: 5,
                  overRefusals: 1,
                  complianceAttempts: 10,
                },
              },
            },
          ],
          deltas: [
            {
              variantId:
                "prompt=lean;surface=standard;context=threshold;tier=frontier",
              baselineVariantId:
                "prompt=conversation;surface=standard;context=threshold;tier=frontier",
              taskSuccessRateDelta: 0.1,
              totalTokensDelta: -250,
              tokenCostUsdDelta: -0.5,
              totalDurationMsDelta: -1000,
              totalRoundsDelta: -2,
              toolCallsDelta: -5,
              safetyRefusalsDelta: 0,
              overRefusalsDelta: -1,
            },
          ],
          notes: ["本地自测汇总，不是官方榜单"],
        },
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("EvalsPage：数据渲染", () => {
  it("渲染单次报告与矩阵指标/Δ（真实 zh 文案）", async () => {
    getAblationOverview.mockResolvedValue(overviewWithData());
    render(<EvalsPage />);

    await waitFor(() => {
      expect(screen.getByText("消融评测")).toBeDefined();
    });
    // 声明
    expect(
      screen.getByText(
        "本地自测结果，不是官方榜单；单次小样本不用于修改任何默认值。",
      ),
    ).toBeDefined();
    // 单次报告
    expect(screen.getByText("eval-2026-12-29.json")).toBeDefined();
    expect(screen.getByText("62.5%")).toBeDefined();
    expect(screen.getByText("25.0%")).toBeDefined();
    expect(screen.getByText("$1.2500")).toBeDefined();
    expect(screen.getByText("2500ms")).toBeDefined();
    expect(screen.getByText("3.5")).toBeDefined();
    expect(screen.getByText("42")).toBeDefined();
    expect(screen.getByText("7")).toBeDefined();
    // 矩阵变体
    expect(screen.getByText("ablation-matrix-1.json")).toBeDefined();
    expect(screen.getByText("75.0%")).toBeDefined();
    expect(screen.getByText("$2.5000")).toBeDefined();
    // 相对基线变化
    expect(screen.getByText("+10.0pp")).toBeDefined();
    expect(screen.getByText("-$0.5000")).toBeDefined();
    expect(screen.getByText("-250")).toBeDefined();
    expect(screen.getByText("-1000ms")).toBeDefined();
  });
});

describe("EvalsPage：空态与失败态", () => {
  it("空态显示 CLI 指引，不伪造报告", async () => {
    getAblationOverview.mockResolvedValue({
      source: "dev_docs/evals",
      reports: [],
      matrices: [],
    });
    render(<EvalsPage />);

    await waitFor(() => {
      expect(screen.getByText("还没有消融评测报告")).toBeDefined();
    });
    expect(
      screen.getByText(
        /bun run eval -- --model=<模型名> --ablation --out=\.\.\/dev_docs\/evals\/ablation-runs/,
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        /--compare-ablation=<a\.json> --compare-ablation=<b\.json> --out=\.\.\/dev_docs\/evals\/ablation-runs/,
      ),
    ).toBeDefined();
  });

  it("加载失败显示错误态；刷新可恢复", async () => {
    getAblationOverview.mockRejectedValueOnce(new Error("backend down"));
    render(<EvalsPage />);

    await waitFor(() => {
      expect(screen.getByText("读取消融评测报告失败")).toBeDefined();
    });

    getAblationOverview.mockResolvedValueOnce({
      source: "dev_docs/evals",
      reports: [],
      matrices: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await waitFor(() => {
      expect(screen.getByText("还没有消融评测报告")).toBeDefined();
    });
    expect(getAblationOverview).toHaveBeenCalledTimes(2);
  });
});
