/**
 * VoiceSelector Provider 切换异步竞态回归（Issue #1743）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { VoiceSelector } from "../components/views/VoiceSelector";
import { http as apiHttp } from "../services/httpClient";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("VoiceSelector Provider 切换竞态", () => {
  it("旧 Provider 的迟到响应不覆盖新 Provider 语音列表", async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    vi.spyOn(apiHttp, "get").mockImplementation(((
      _url: string,
      options?: { params?: Record<string, unknown> },
    ) => {
      const provider = String(options?.params?.provider ?? "");
      return new Promise((resolve) => {
        resolvers[provider] = resolve;
      });
    }) as never);

    const { container, rerender, unmount } = render(
      <VoiceSelector provider="edge" value="" onChange={vi.fn()} />,
    );
    await waitFor(() => expect(resolvers.edge).toBeDefined());

    rerender(<VoiceSelector provider="piper" value="" onChange={vi.fn()} />);
    await waitFor(() => expect(resolvers.piper).toBeDefined());

    resolvers.piper!({
      ok: true,
      data: [{ id: "piper-voice", name: "PiperVoice", language: "en" }],
    });
    await waitFor(() => {
      expect(container.textContent).toContain("PiperVoice");
    });

    resolvers.edge!({
      ok: true,
      data: [{ id: "edge-voice", name: "EdgeVoice", language: "en" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.textContent).toContain("PiperVoice");
    expect(container.textContent).not.toContain("EdgeVoice");
    unmount();
  });
});
