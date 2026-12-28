import { beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("../httpClient", () => ({ httpLegacy: httpMock }));

import { evalReportService } from "../evalReportService";

describe("evalReportService.getAblationOverview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("读 /v1/evals/ablation 并透传合法概览", async () => {
    const payload = {
      source: "dev_docs/evals",
      reports: [
        {
          file: "ablation-runs/eval-1.json",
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
            metrics: { taskSuccessRate: 0.5 },
          },
        },
      ],
      matrices: [],
    };
    httpMock.get.mockResolvedValue(payload);

    await expect(evalReportService.getAblationOverview()).resolves.toEqual(
      payload,
    );
    expect(httpMock.get).toHaveBeenCalledWith("/v1/evals/ablation");
  });

  it("响应缺 reports/matrices 数组 ⇒ 抛错（不伪装空数据）", async () => {
    httpMock.get.mockResolvedValue({ source: "dev_docs/evals" });

    await expect(evalReportService.getAblationOverview()).rejects.toThrow();
  });

  it("响应为空 ⇒ 抛错", async () => {
    httpMock.get.mockResolvedValue(null);

    await expect(evalReportService.getAblationOverview()).rejects.toThrow();
  });
});
