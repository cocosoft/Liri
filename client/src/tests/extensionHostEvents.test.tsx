/**
 * W5：HostBridge 宿主事件 → toast / composer / hotkey 转发。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useExtensionHostEvents } from "@/hooks/useExtensionHostEvents";
import {
  registerComposerInsert,
  resetComposerBridge,
} from "@/lib/composerBridge";
import { useToastStore } from "@/stores/toastStore";

afterEach(() => {
  resetComposerBridge();
  useToastStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

describe("useExtensionHostEvents（W5）", () => {
  it("通知转为 toast，composer 上下文插入输入框，热键触发转发事件", () => {
    const inserted: string[] = [];
    const dispose = registerComposerInsert((text) => inserted.push(text));
    const triggered = vi.fn();
    window.addEventListener("liri:extension-hotkey-trigger", triggered);
    renderHook(() => useExtensionHostEvents());

    act(() => {
      window.dispatchEvent(
        new CustomEvent("liri:extension-notification", {
          detail: {
            extensionId: "openliri.wb-tts",
            title: "语音完成",
            message: "音频已保存",
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("liri:extension-composer-context", {
          detail: {
            extensionId: "openliri.wb-tts",
            type: "text",
            content: "请总结这段语音",
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("liri:extension-hotkey", {
          detail: {
            extensionId: "openliri.wb-tts",
            accelerator: "Ctrl+Shift+L",
          },
        }),
      );
    });

    expect(useToastStore.getState().toasts[0]?.message).toContain("语音完成");
    expect(inserted).toEqual(["请总结这段语音"]);
    expect(triggered).not.toHaveBeenCalled();

    // 注册后真实按键才触发匹配（修饰键需完全一致）
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "L",
          ctrlKey: true,
          shiftKey: true,
        }),
      );
    });
    expect(triggered).toHaveBeenCalledTimes(1);
    expect(triggered.mock.calls[0]?.[0]).toMatchObject({
      detail: {
        extensionId: "openliri.wb-tts",
        accelerator: "Ctrl+Shift+L",
      },
    });
    window.removeEventListener("liri:extension-hotkey-trigger", triggered);
    dispose();
  });
});
