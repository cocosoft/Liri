import { describe, expect, it } from "vitest";

import { matchesAccelerator, parseAccelerator } from "../extensionHotkeys";

describe("extensionHotkeys（W5）", () => {
  it("解析修饰键别名与常见按键", () => {
    expect(parseAccelerator("Control+Shift+L")).toEqual({
      ctrl: true,
      shift: true,
      alt: false,
      meta: false,
      key: "l",
    });
    expect(parseAccelerator("Cmd+Space")).toMatchObject({
      meta: true,
      key: " ",
    });
    expect(parseAccelerator("Ctrl+")).toBeNull();
    expect(parseAccelerator("Hyper+L")).toBeNull();
  });

  it("修饰键必须完全匹配，避免抢占其他组合键", () => {
    const base = {
      key: "l",
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
    };
    expect(matchesAccelerator(base, "Ctrl+Shift+L")).toBe(true);
    expect(matchesAccelerator(base, "Ctrl+L")).toBe(false);
    expect(matchesAccelerator(base, "Ctrl+Alt+L")).toBe(false);
    expect(matchesAccelerator({ ...base, key: "Escape" }, "Esc")).toBe(false);
  });
});
