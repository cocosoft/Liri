import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderFormData, ProviderInfo } from "../../types";

const providerServiceMock = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  toggle: vi.fn(),
  test: vi.fn(),
  fetchModels: vi.fn(),
  createModel: vi.fn(),
  bulkImportModels: vi.fn(),
}));

const modelServiceMock = vi.hoisted(() => ({
  list: vi.fn(),
  listOrphanModels: vi.fn(),
  update: vi.fn(),
  toggle: vi.fn(),
  remove: vi.fn(),
  test: vi.fn(),
}));

vi.mock("../../services/providerService", () => ({
  providerService: providerServiceMock,
}));
vi.mock("../../services/modelService", () => ({
  modelService: modelServiceMock,
}));
vi.mock("../../services/sseService", () => ({
  sseService: { on: vi.fn() },
}));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));

import { useModelAdminStore } from "../modelAdminStore";

const provider: ProviderInfo = {
  id: "p-1",
  name: "Provider A",
  providerType: "openai",
  baseUrl: "https://api.example.com/v1",
  isActive: true,
  sortIndex: 0,
  requiresAuth: true,
  createdAt: 1,
  updatedAt: 2,
};

const providerForm: ProviderFormData = {
  name: "Provider A",
  providerType: "openai",
  baseUrl: "https://api.example.com/v1",
  apiKey: "",
  modelsUrl: "",
  notes: "",
  requiresAuth: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  useModelAdminStore.setState({
    providers: [],
    orphanModels: [],
    isLoading: false,
    error: null,
    savingId: null,
  });
});

describe("modelAdminStore 写操作结果", () => {
  it("createProvider 成功返回 true 并刷新列表", async () => {
    providerServiceMock.create.mockResolvedValue(provider);
    providerServiceMock.list.mockResolvedValue([provider]);

    const ok = await useModelAdminStore.getState().createProvider(providerForm);

    expect(ok).toBe(true);
    expect(useModelAdminStore.getState().providers).toEqual([provider]);
    expect(useModelAdminStore.getState().savingId).toBeNull();
  });

  it("createProvider 失败返回 false、设置 error 并复位 savingId", async () => {
    providerServiceMock.create.mockRejectedValue(new Error("创建失败"));

    const ok = await useModelAdminStore.getState().createProvider(providerForm);

    expect(ok).toBe(false);
    expect(useModelAdminStore.getState().error).toBe("创建失败");
    expect(useModelAdminStore.getState().savingId).toBeNull();
  });

  it("updateProvider 失败返回 false（乐观并发 409 等）", async () => {
    providerServiceMock.update.mockRejectedValue(new Error("stale write"));

    const ok = await useModelAdminStore
      .getState()
      .updateProvider("p-1", { name: "Renamed" });

    expect(ok).toBe(false);
    expect(useModelAdminStore.getState().error).toBe("stale write");
    expect(useModelAdminStore.getState().savingId).toBeNull();
  });

  it("updateProvider 成功返回 true", async () => {
    providerServiceMock.update.mockResolvedValue(provider);
    providerServiceMock.list.mockResolvedValue([provider]);

    const ok = await useModelAdminStore
      .getState()
      .updateProvider("p-1", { name: "Renamed" });

    expect(ok).toBe(true);
  });

  it("createModel 失败返回 false", async () => {
    providerServiceMock.createModel.mockRejectedValue(new Error("模型已存在"));

    const ok = await useModelAdminStore.getState().createModel({
      modelId: "m-1",
      providerId: "p-1",
    });

    expect(ok).toBe(false);
    expect(useModelAdminStore.getState().error).toBe("模型已存在");
    expect(useModelAdminStore.getState().savingId).toBeNull();
  });

  it("createModel 成功返回 true", async () => {
    providerServiceMock.createModel.mockResolvedValue({});
    providerServiceMock.list.mockResolvedValue([provider]);

    const ok = await useModelAdminStore.getState().createModel({
      modelId: "m-1",
      providerId: "p-1",
    });

    expect(ok).toBe(true);
  });

  it("rebindModel 失败返回 false（不得假成功）", async () => {
    useModelAdminStore.setState({
      orphanModels: [
        {
          id: "uuid-1",
          modelId: "m-1",
          displayName: "M1",
          providerId: "gone",
          enabled: false,
          isCustom: true,
        },
      ],
    });
    modelServiceMock.update.mockRejectedValue(new Error("provider not found"));

    const ok = await useModelAdminStore.getState().rebindModel("uuid-1", "p-1");

    expect(ok).toBe(false);
    expect(useModelAdminStore.getState().error).toBe("provider not found");
  });

  it("rebindModel 成功返回 true 并刷新孤儿/供应商列表", async () => {
    useModelAdminStore.setState({
      orphanModels: [
        {
          id: "uuid-1",
          modelId: "m-1",
          displayName: "M1",
          providerId: "gone",
          enabled: false,
          isCustom: true,
        },
      ],
    });
    modelServiceMock.update.mockResolvedValue({});
    modelServiceMock.toggle.mockResolvedValue(true);
    modelServiceMock.listOrphanModels.mockResolvedValue([]);
    providerServiceMock.list.mockResolvedValue([provider]);

    const ok = await useModelAdminStore.getState().rebindModel("uuid-1", "p-1");

    expect(ok).toBe(true);
    expect(useModelAdminStore.getState().orphanModels).toEqual([]);
    expect(useModelAdminStore.getState().providers).toEqual([provider]);
  });

  it("toggleProvider 失败返回 false、成功返回 true", async () => {
    providerServiceMock.toggle.mockRejectedValueOnce(
      new Error("toggle failed"),
    );
    const failed = await useModelAdminStore.getState().toggleProvider("p-1");
    expect(failed).toBe(false);
    expect(useModelAdminStore.getState().error).toBe("toggle failed");

    providerServiceMock.toggle.mockResolvedValueOnce(provider);
    providerServiceMock.list.mockResolvedValue([provider]);
    const ok = await useModelAdminStore.getState().toggleProvider("p-1");
    expect(ok).toBe(true);
  });
});
