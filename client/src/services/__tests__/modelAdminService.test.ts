import { beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
  put: vi.fn(),
  post: vi.fn(),
}));

vi.mock("../httpClient", () => ({ httpLegacy: httpMock }));

import { modelAdminService } from "../modelAdminService";

describe("modelAdminService.deleteModelOverride", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    httpMock.delete.mockResolvedValue({ success: true });
  });

  it("删除扁平 override 叶子键，不误删前缀相近模型", async () => {
    httpMock.get.mockResolvedValue({
      "models.overrides.gemini-2.5-flash.imagePixelBudget": 500000,
      "models.overrides.gemini-2.5-flash.imageMaxBytes": 200000,
      "models.overrides.gemini-2.5-flash-legacy.imagePixelBudget": 999,
      "models.overrides.gemini-2.5-flashy.imageMaxBytes": 888,
      "unrelated.key": 1,
    });

    await modelAdminService.deleteModelOverride("gemini-2.5-flash");

    expect(httpMock.get).toHaveBeenCalledWith("/v1/config");
    const deleted = httpMock.delete.mock.calls.map((c) => c[0]).sort();
    expect(deleted).toEqual([
      "/v1/config/models.overrides.gemini-2.5-flash.imageMaxBytes",
      "/v1/config/models.overrides.gemini-2.5-flash.imagePixelBudget",
    ]);
  });

  it("同时删除整段 override 键（嵌套/旧形态）", async () => {
    httpMock.get.mockResolvedValue({
      "models.overrides.qwen2.5-vl": { imagePixelBudget: 1 },
      "models.overrides.qwen2.5-vl.imageMaxBytes": 2,
    });

    await modelAdminService.deleteModelOverride("qwen2.5-vl");

    const deleted = httpMock.delete.mock.calls.map((c) => c[0]).sort();
    expect(deleted).toEqual([
      "/v1/config/models.overrides.qwen2.5-vl",
      "/v1/config/models.overrides.qwen2.5-vl.imageMaxBytes",
    ]);
  });

  it("删除含特殊字符模型 ID 的 URL 编码键", async () => {
    httpMock.get.mockResolvedValue({
      "models.overrides.qwen3-vl%3Alatest.imagePixelBudget": 1,
      "models.overrides.qwen3-vl%3Alatest.imageMaxBytes": 2,
      "models.overrides.registry.ollama.ai%2Flibrary%2Fqwen3-vl%3Alatest.imagePixelBudget": 3,
      "models.overrides.other.imagePixelBudget": 4,
    });

    await modelAdminService.deleteModelOverride("qwen3-vl:latest");

    const deleted = httpMock.delete.mock.calls.map((c) => c[0]).sort();
    expect(deleted).toEqual([
      "/v1/config/models.overrides.qwen3-vl%3Alatest.imageMaxBytes",
      "/v1/config/models.overrides.qwen3-vl%3Alatest.imagePixelBudget",
    ]);
  });
});
