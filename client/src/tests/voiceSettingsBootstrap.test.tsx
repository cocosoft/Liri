/**
 * 语音设置启动加载回归（P1-11）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useVoiceStore } from "../stores/voiceStore";
import { useVoiceSettingsBootstrap } from "../hooks/useVoiceSettingsBootstrap";

function Probe() {
  useVoiceSettingsBootstrap();
  return null;
}

afterEach(() => {
  cleanup();
});

describe("useVoiceSettingsBootstrap", () => {
  it("settings 为空时挂载即触发一次 loadSettings", async () => {
    const loadSettings = vi.fn().mockResolvedValue(undefined);
    useVoiceStore.setState({ settings: null, loadSettings });

    render(<Probe />);

    await waitFor(() => expect(loadSettings).toHaveBeenCalledTimes(1));
  });
});
