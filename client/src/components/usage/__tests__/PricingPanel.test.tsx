import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ModelPricingRecord } from "../../../services/usageService";

const tMock = vi.hoisted(() => (key: string) => key);
const usageServiceMock = vi.hoisted(() => ({
  listPricing: vi.fn(),
  upsertPricing: vi.fn(),
  removePricing: vi.fn(),
}));

vi.mock("../../../services/usageService", () => ({
  usageService: usageServiceMock,
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: (selector: (s: { config: { theme: string } }) => unknown) =>
    selector({ config: { theme: "light" } }),
}));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import PricingPanel from "../PricingPanel";

const existingRecord: ModelPricingRecord = {
  id: "p-1",
  modelId: "existing-model",
  displayName: "Existing Model",
  inputCostPerMillion: 1,
  outputCostPerMillion: 2,
  cacheReadCostPerMillion: 0,
  cacheWriteCostPerMillion: 0,
  costMultiplier: 1,
  pricingSource: "default",
  isCustom: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  usageServiceMock.listPricing.mockResolvedValue([]);
  usageServiceMock.upsertPricing.mockResolvedValue({});
  usageServiceMock.removePricing.mockResolvedValue(undefined);
});

describe("PricingPanel 手工定价标记（Issue #229）", () => {
  it("新增定价提交 pricingSource=manual 且 isCustom=true", async () => {
    render(<PricingPanel />);
    await waitFor(() =>
      expect(usageServiceMock.listPricing).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByText("common.pricingAdd"));

    fireEvent.change(
      screen.getByPlaceholderText("common.pricingModelIdPlaceholder"),
      { target: { value: "new-model" } },
    );
    fireEvent.change(screen.getByPlaceholderText("0.5"), {
      target: { value: "3" },
    });
    fireEvent.change(screen.getByPlaceholderText("2.0"), {
      target: { value: "4" },
    });
    fireEvent.click(screen.getByText("common.pricingSave"));

    await waitFor(() =>
      expect(usageServiceMock.upsertPricing).toHaveBeenCalledTimes(1),
    );
    const payload = usageServiceMock.upsertPricing.mock.calls[0][0];
    expect(payload.modelId).toBe("new-model");
    expect(payload.inputCostPerMillion).toBe(3);
    expect(payload.outputCostPerMillion).toBe(4);
    expect(payload.pricingSource).toBe("manual");
    expect(payload.isCustom).toBe(true);
  });

  it("编辑已有定价提交 pricingSource=manual 且不传 isCustom 覆盖原值", async () => {
    usageServiceMock.listPricing.mockResolvedValue([existingRecord]);
    render(<PricingPanel />);
    await waitFor(() =>
      expect(screen.getByText("existing-model")).toBeTruthy(),
    );

    fireEvent.click(screen.getByText("common.edit"));
    fireEvent.click(screen.getByText("common.pricingSave"));

    await waitFor(() =>
      expect(usageServiceMock.upsertPricing).toHaveBeenCalledTimes(1),
    );
    const payload = usageServiceMock.upsertPricing.mock.calls[0][0];
    expect(payload.modelId).toBe("existing-model");
    expect(payload.pricingSource).toBe("manual");
    expect(payload).not.toHaveProperty("isCustom");
  });
});

describe("PricingPanel 表单校验（Issue #834）", () => {
  it("modelId 为空时显示校验错误且不提交", async () => {
    render(<PricingPanel />);
    await waitFor(() =>
      expect(usageServiceMock.listPricing).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByText("common.pricingAdd"));
    fireEvent.click(screen.getByText("common.pricingSave"));

    expect(screen.getByText("common.pricingModelIdRequired")).toBeTruthy();
    expect(usageServiceMock.upsertPricing).not.toHaveBeenCalled();
  });

  it("价格为负数或非法时显示校验错误且不提交", async () => {
    render(<PricingPanel />);
    await waitFor(() =>
      expect(usageServiceMock.listPricing).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByText("common.pricingAdd"));
    fireEvent.change(
      screen.getByPlaceholderText("common.pricingModelIdPlaceholder"),
      { target: { value: "bad-price-model" } },
    );
    fireEvent.change(screen.getByPlaceholderText("0.5"), {
      target: { value: "-1" },
    });
    fireEvent.change(screen.getByPlaceholderText("2.0"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByText("common.pricingSave"));

    expect(screen.getByText("common.pricingInvalidCost")).toBeTruthy();
    expect(usageServiceMock.upsertPricing).not.toHaveBeenCalled();
  });
});
