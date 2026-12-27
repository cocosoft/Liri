/**
 * voiceService 设置接口回退语义回归（Issue #1548）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceService } from "../services/voiceService";
import { HTTPClientError, httpLegacy } from "../services/httpClient";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("voiceService 设置接口回退语义", () => {
  it("统一端点 400 校验错误直接抛出，不回退旧端点", async () => {
    const putSpy = vi
      .spyOn(httpLegacy, "put")
      .mockRejectedValue(new HTTPClientError("invalid settings", 400));

    await expect(voiceService.updateSettings({})).rejects.toThrow(
      "invalid settings",
    );
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it("统一端点 404 时仍回退旧端点并返回归一化设置", async () => {
    const legacySettings = {
      config: { inputLanguage: "zh-CN" },
      wakeWords: [],
      hotkeys: {},
    };
    const putSpy = vi
      .spyOn(httpLegacy, "put")
      .mockRejectedValueOnce(new HTTPClientError("not found", 404))
      .mockResolvedValueOnce(legacySettings as never);

    const result = await voiceService.updateSettings({});

    expect(result.config.inputLanguage).toBe("zh-CN");
    expect(putSpy).toHaveBeenCalledTimes(2);
  });
});
