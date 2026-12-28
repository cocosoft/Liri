/**
 * STTTestPage 转录中卸载清理计时器回归（Issue #1747）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import STTTestPage from "../components/views/STTTestPage";
import { voiceService } from "../services/voiceService";

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

function setMediaDevices(value: unknown): void {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

beforeEach(() => {
  vi.spyOn(voiceService, "getProviders").mockResolvedValue(["local"]);
  setMediaDevices({
    getUserMedia: vi.fn(),
    enumerateDevices: vi.fn().mockResolvedValue([]),
  });
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:test-audio"),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    setMediaDevices(undefined);
  }
});

describe("STTTestPage 转录中卸载计时器清理", () => {
  it("转录 pending 时卸载清理 elapsedTimer interval", async () => {
    const transcribeSpy = vi
      .spyOn(voiceService, "transcribe")
      .mockImplementation(() => new Promise(() => {}) as never);

    const { container, unmount } = render(<STTTestPage />);
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(["audio"], "a.wav", { type: "audio/wav" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const transcribeButton = Array.from(
      container.querySelectorAll("button"),
    ).find((button) => button.textContent?.includes("执行转录"))!;
    expect(transcribeButton).toBeDefined();
    fireEvent.click(transcribeButton);
    await waitFor(() => expect(transcribeSpy).toHaveBeenCalled());

    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
  });
});
