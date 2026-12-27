import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "../../types";

const modelServiceMock = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
  toggle: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../services/modelService", () => ({
  modelService: modelServiceMock,
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
}));

import { useModelStore } from "../modelStore";

const baseModel: ModelInfo = {
  id: "uuid-1",
  modelId: "m-1",
  name: "Model One",
  provider: "Provider A",
  providerId: "provider-1",
  type: "chat",
  context_length: 128000,
  capabilities: ["tool_use", "vision"],
  maxOutputTokens: 8192,
  enabled: true,
  pricing: { inputPer1M: 1, outputPer1M: 2 },
};

describe("modelStore.updateModel — 保持 ModelInfo 契约", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useModelStore.setState({
      models: [baseModel],
      isLoading: false,
      error: null,
    });
  });

  it("PUT 返回 DB record 时，必须重新拉取 canonical 列表替换 state", async () => {
    // 后端 PUT 返回的是 ModelPricingRecord（字段名与 ModelInfo 不同）
    modelServiceMock.update.mockResolvedValue({
      id: "uuid-1",
      modelId: "m-1",
      displayName: "Model One",
      contextWindow: 128000,
      maxOutputTokens: 8192,
      enabled: true,
    });
    const canonicalAfterEdit: ModelInfo = {
      ...baseModel,
      name: "Model One Renamed",
      capabilities: ["vision"],
      pricing: { inputPer1M: 3, outputPer1M: 4 },
    };
    modelServiceMock.list.mockResolvedValue([canonicalAfterEdit]);

    const result = await useModelStore
      .getState()
      .updateModel("uuid-1", { capabilities: ["vision"], maxPixels: 0 });

    expect(modelServiceMock.list).toHaveBeenCalledTimes(1);
    expect(useModelStore.getState().models).toEqual([canonicalAfterEdit]);
    expect(result).toEqual(canonicalAfterEdit);
    expect(result.name).toBe("Model One Renamed");
    expect(result.context_length).toBe(128000);
  });
});

describe("modelStore toggle/delete 错误清理（Issue #1061）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useModelStore.setState({
      models: [baseModel],
      isLoading: false,
      error: null,
    });
  });

  it("toggle 重试成功清除旧 error", async () => {
    useModelStore.setState({ error: "old error" });
    modelServiceMock.toggle.mockResolvedValue(false);

    await useModelStore.getState().toggleModel("uuid-1");

    const state = useModelStore.getState();
    expect(state.error).toBeNull();
    expect(state.models[0].enabled).toBe(false);
  });

  it("delete 成功清除旧 error", async () => {
    useModelStore.setState({ error: "old error" });
    modelServiceMock.remove.mockResolvedValue(undefined);

    await useModelStore.getState().deleteModel("uuid-1");

    const state = useModelStore.getState();
    expect(state.error).toBeNull();
    expect(state.models).toEqual([]);
  });

  it("toggle 失败仍写入 error 并抛出", async () => {
    modelServiceMock.toggle.mockRejectedValue(new Error("toggle failed"));

    await expect(
      useModelStore.getState().toggleModel("uuid-1"),
    ).rejects.toThrow("toggle failed");
    expect(useModelStore.getState().error).toBe("toggle failed");
  });
});
