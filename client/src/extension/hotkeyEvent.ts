/**
 * W5：热键触发事件（宿主 → iframe HostBridge event）。
 */
export interface HotkeyTriggerMessage {
  kind: "liri-host-bridge-event";
  version: 1;
  event: "hotkey.trigger";
  accelerator: string;
}

export function buildHotkeyTriggerMessage(
  accelerator: unknown,
): HotkeyTriggerMessage | null {
  if (typeof accelerator !== "string") return null;
  const normalized = accelerator.trim();
  if (!normalized || normalized.length > 80) return null;
  return {
    kind: "liri-host-bridge-event",
    version: 1,
    event: "hotkey.trigger",
    accelerator: normalized,
  };
}
