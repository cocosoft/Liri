/**
 * 客户端 voiceService.transcribe 错误回退语义回归（Issue #1435）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceService } from "../services/voiceService";
import { http as apiHttp, httpLegacy as http } from "../services/httpClient";

const audioBlob = new Blob(["audio"], { type: "audio/webm" });

beforeEach(() => {
  Object.defineProperty(navigator, "onLine", {
    value: true,
    configurable: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("voiceService.transcribe 回退语义", () => {
  it("服务端非 2xx 错误直接失败，不触发 base64 二次请求", async () => {
    const apiSpy = vi.spyOn(apiHttp, "post").mockResolvedValue({
      ok: false,
      error: { message: "forbidden" },
    } as never);
    const legacySpy = vi.spyOn(http, "post").mockResolvedValue({
      text: "fallback",
      confidence: 1,
      isFinal: true,
    } as never);

    await expect(voiceService.transcribe(audioBlob)).rejects.toThrow(
      /forbidden/,
    );

    expect(apiSpy).toHaveBeenCalledTimes(1);
    expect(legacySpy).not.toHaveBeenCalled();
  });

  it("二进制请求真正传输异常时仍回退 base64 JSON 并返回结果", async () => {
    const apiSpy = vi
      .spyOn(apiHttp, "post")
      .mockRejectedValue(new Error("network down"));
    const legacySpy = vi.spyOn(http, "post").mockResolvedValue({
      text: "fallback",
      confidence: 1,
      isFinal: true,
    } as never);

    const result = await voiceService.transcribe(audioBlob);

    expect(result.text).toBe("fallback");
    expect(apiSpy).toHaveBeenCalledTimes(1);
    expect(legacySpy).toHaveBeenCalledTimes(1);
  });
});
