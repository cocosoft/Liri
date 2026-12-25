import { describe, expect, it } from "vitest";
import { isMainSidebarSession } from "../utils/sessionVisibility";

describe("sidechat 主侧栏隐藏", () => {
  it("普通会话可见，sideChat 会话隐藏", () => {
    expect(isMainSidebarSession({})).toBe(true);
    expect(isMainSidebarSession({ sideChat: false })).toBe(true);
    expect(isMainSidebarSession({ sideChat: true })).toBe(false);
  });
});
