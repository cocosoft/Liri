/**
 * TTSPersonaEditor Provider 切换语音列表竞态回归（Issue #1746）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { http as apiHttp } from "../services/httpClient";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogFooter: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
}));

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("TTSPersonaEditor Provider 切换竞态", () => {
  it("旧 Provider 的迟到 voices 响应不覆盖新 Provider 语音列表", async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    vi.spyOn(apiHttp, "get").mockImplementation(((
      url: string,
      options?: { params?: Record<string, unknown> },
    ) => {
      if (url === "/v1/tts/providers") {
        return Promise.resolve({
          ok: true,
          data: [{ name: "edge" }, { name: "piper" }],
        });
      }
      if (url === "/v1/voice/voices") {
        const provider = String(options?.params?.provider ?? "");
        return new Promise((resolve) => {
          resolvers[provider] = resolve;
        });
      }
      return Promise.resolve({ ok: true, data: [] });
    }) as never);

    const { TTSPersonaEditor } =
      await import("../components/views/TTSPersonaEditor");
    const { container, unmount } = render(
      <TTSPersonaEditor
        open
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
        persona={{
          id: "p1",
          name: "Persona",
          provider: "edge",
          voice: "edge-voice",
          speed: 1,
          language: "zh-CN",
          format: "mp3",
        }}
      />,
    );

    await waitFor(() => expect(resolvers.edge).toBeDefined());
    const providerSelect = Array.from(
      container.querySelectorAll("select"),
    ).find((select) =>
      Array.from(select.options).some((option) => option.value === "piper"),
    )!;
    expect(providerSelect).toBeDefined();

    fireEvent.change(providerSelect, { target: { value: "piper" } });
    await waitFor(() => expect(resolvers.piper).toBeDefined());

    resolvers.piper!({
      ok: true,
      data: [{ id: "piper-voice", name: "PiperVoice" }],
    });
    await waitFor(() => {
      expect(container.textContent).toContain("PiperVoice");
    });

    resolvers.edge!({
      ok: true,
      data: [{ id: "edge-voice", name: "EdgeVoice" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.textContent).toContain("PiperVoice");
    expect(container.textContent).not.toContain("EdgeVoice");
    unmount();
  });
});
