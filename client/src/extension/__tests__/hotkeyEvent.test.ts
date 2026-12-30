import { describe, expect, it } from "vitest";

import { buildHotkeyTriggerMessage } from "../hotkeyEvent";

describe("hotkeyEvent（W5）", () => {
  it("构建带截断校验的 hotkey.trigger 事件", () => {
    expect(buildHotkeyTriggerMessage(" Ctrl+Shift+L ")).toEqual({
      kind: "liri-host-bridge-event",
      version: 1,
      event: "hotkey.trigger",
      accelerator: "Ctrl+Shift+L",
    });
    expect(buildHotkeyTriggerMessage("")).toBeNull();
    expect(buildHotkeyTriggerMessage("x".repeat(81))).toBeNull();
    expect(buildHotkeyTriggerMessage(123)).toBeNull();
  });
});
