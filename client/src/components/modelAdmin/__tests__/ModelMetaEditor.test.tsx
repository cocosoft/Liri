import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ModelInfo } from "../../../types";

const mocks = vi.hoisted(() => ({
  modelService: { update: vi.fn(), list: vi.fn() },
  modelAdminService: {
    saveModelOverride: vi.fn(),
    deleteModelOverride: vi.fn(),
  },
  configService: { list: vi.fn() },
  capabilityService: {
    getCategories: vi.fn(),
    getCapabilitiesCached: vi.fn(),
    getDisplayName: vi.fn((cap: { key: string }) => cap.key),
    getCategoryDisplayNameByKey: vi.fn((_cats: unknown, key: string) => key),
  },
}));

vi.mock("../../../services/modelService", () => ({
  modelService: mocks.modelService,
}));
vi.mock("../../../services/modelAdminService", () => ({
  modelAdminService: mocks.modelAdminService,
}));
vi.mock("../../../services/configService", () => ({
  configService: mocks.configService,
}));
vi.mock("../../../services/capabilityService", () => ({
  capabilityService: mocks.capabilityService,
}));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "zh" },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import ModelMetaEditor from "../ModelMetaEditor";

const model: ModelInfo = {
  id: "uuid-1",
  modelId: "canonical-m-1",
  name: "My Model",
  provider: "Provider A",
  providerId: "provider-1",
  type: "chat",
  context_length: 128000,
  capabilities: ["tool_use"],
  maxOutputTokens: 8192,
  maxPixels: 0,
  enabled: true,
  pricing: { inputPer1M: 1, outputPer1M: 2 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.configService.list.mockResolvedValue({});
  mocks.modelAdminService.saveModelOverride.mockResolvedValue(undefined);
  mocks.modelAdminService.deleteModelOverride.mockResolvedValue(undefined);
  mocks.modelService.update.mockResolvedValue({});
  mocks.capabilityService.getCategories.mockResolvedValue([
    { key: "tools", sortOrder: 1 },
  ]);
  mocks.capabilityService.getCapabilitiesCached.mockResolvedValue([
    { key: "tool_use", category: "tools", sortOrder: 1 },
    { key: "vision", category: "tools", sortOrder: 2 },
  ]);
});

async function renderEditor(target: ModelInfo = model) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const utils = render(
    <ModelMetaEditor model={target} onClose={onClose} onSaved={onSaved} />,
  );
  await waitFor(() => {
    expect(screen.getByDisplayValue(target.name)).toBeTruthy();
  });
  return { ...utils, onClose, onSaved };
}

describe("ModelMetaEditor — DB 事实源", () => {
  it("用模型名与 DB 字段初始化（不显示 UUID / 不按 type 反推能力）", async () => {
    const { container } = await renderEditor();

    expect(screen.queryByDisplayValue("uuid-1")).toBeNull();
    expect(screen.getByDisplayValue("128000")).toBeTruthy();
    expect(screen.getByDisplayValue("8192")).toBeTruthy();

    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].checked).toBe(true); // tool_use
    expect(checkboxes[1].checked).toBe(false); // vision
  });

  it("保存写入 DB；未改价格不提交价格字段；图片预算 override 使用规范 modelId", async () => {
    const { container, onSaved, onClose } = await renderEditor();

    fireEvent.change(screen.getByDisplayValue("My Model"), {
      target: { value: "Renamed Model" },
    });
    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    fireEvent.click(checkboxes[1]); // 勾选 vision
    fireEvent.change(screen.getByPlaceholderText("4096"), {
      target: { value: "1024" },
    });
    fireEvent.click(screen.getByText("common.save"));

    await waitFor(() => expect(mocks.modelService.update).toHaveBeenCalled());
    const [id, params] = mocks.modelService.update.mock.calls[0];
    expect(id).toBe("uuid-1");
    expect(params.displayName).toBe("Renamed Model");
    expect(params.capabilities).toEqual(["tool_use", "vision"]);
    expect(params.contextWindow).toBe(128000);
    expect(params.maxOutputTokens).toBe(8192);
    expect(params).not.toHaveProperty("inputCostPerMillion");
    expect(params).not.toHaveProperty("outputCostPerMillion");

    await waitFor(() =>
      expect(mocks.modelAdminService.saveModelOverride).toHaveBeenCalledWith(
        "canonical-m-1",
        expect.objectContaining({ imagePixelBudget: 1024 }),
      ),
    );
    expect(mocks.modelAdminService.saveModelOverride).not.toHaveBeenCalledWith(
      "uuid-1",
      expect.anything(),
    );
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("修改价格时才提交对应价格字段（避免 pricingSource 误变 manual）", async () => {
    await renderEditor();

    fireEvent.change(screen.getByDisplayValue("1"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByText("common.save"));

    await waitFor(() => expect(mocks.modelService.update).toHaveBeenCalled());
    const [, params] = mocks.modelService.update.mock.calls[0];
    expect(params.inputCostPerMillion).toBe(5);
    expect(params).not.toHaveProperty("outputCostPerMillion");
  });

  it("清除图片预算覆盖按规范 modelId 删除 override", async () => {
    mocks.configService.list.mockResolvedValue({
      "models.overrides.canonical-m-1.imagePixelBudget": 1024,
    });
    const { onSaved } = await renderEditor();

    fireEvent.click(screen.getByText("model.clearImageOverride"));

    await waitFor(() =>
      expect(mocks.modelAdminService.deleteModelOverride).toHaveBeenCalledWith(
        "canonical-m-1",
      ),
    );
    expect(
      mocks.modelAdminService.deleteModelOverride,
    ).not.toHaveBeenCalledWith("uuid-1");
    expect(onSaved).toHaveBeenCalled();
  });

  it("无图片预算 override 时清除按钮禁用，不调用删除", async () => {
    await renderEditor();

    const button = screen.getByText(
      "model.clearImageOverride",
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.click(button);
    expect(mocks.modelAdminService.deleteModelOverride).not.toHaveBeenCalled();
  });

  it("配置键为 URL 编码模型名时仍回显图片预算", async () => {
    mocks.configService.list.mockResolvedValue({
      "models.overrides.qwen3-vl%3Alatest.imagePixelBudget": 2048,
    });
    await renderEditor({
      ...model,
      modelId: "qwen3-vl:latest",
      name: "Qwen3 VL",
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue("2048")).toBeTruthy();
    });
  });
});

describe("ModelMetaEditor 输入校验（Issue #908）", () => {
  it("负数价格显示校验错误且不提交", async () => {
    const { onClose, onSaved } = await renderEditor();

    fireEvent.change(screen.getByDisplayValue("1"), {
      target: { value: "-1" },
    });
    fireEvent.click(screen.getByText("common.save"));

    expect(screen.getByText("model.invalidInput")).toBeTruthy();
    expect(mocks.modelService.update).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("非数字价格显示校验错误且不静默保存", async () => {
    const { onClose, onSaved } = await renderEditor();

    fireEvent.change(screen.getByDisplayValue("1"), {
      target: { value: "abc" },
    });
    fireEvent.click(screen.getByText("common.save"));

    expect(screen.getByText("model.invalidInput")).toBeTruthy();
    expect(mocks.modelService.update).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("图片预算输入非法时不删除既有 override 且不提交", async () => {
    mocks.configService.list.mockResolvedValue({
      "models.overrides.canonical-m-1.imagePixelBudget": 1024,
    });
    const { onClose, onSaved } = await renderEditor();
    await waitFor(() => {
      expect(screen.getByDisplayValue("1024")).toBeTruthy();
    });

    fireEvent.change(screen.getByDisplayValue("1024"), {
      target: { value: "-1" },
    });
    fireEvent.click(screen.getByText("common.save"));

    expect(screen.getByText("model.invalidInput")).toBeTruthy();
    expect(mocks.modelAdminService.deleteModelOverride).not.toHaveBeenCalled();
    expect(mocks.modelService.update).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
