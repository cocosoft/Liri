import { describe, expect, it } from "vitest";
import {
  isMainSidebarSession,
  isSessionVisibleInFilter,
} from "../utils/sessionVisibility";

describe("sidechat 主侧栏隐藏", () => {
  it("普通会话可见，sideChat 会话隐藏", () => {
    expect(isMainSidebarSession({})).toBe(true);
    expect(isMainSidebarSession({ sideChat: false })).toBe(true);
    expect(isMainSidebarSession({ sideChat: true })).toBe(false);
  });

  it("sidechat 专用筛选 tab 只展示 sideChat 会话，其余 tab 保持隐藏", () => {
    expect(isSessionVisibleInFilter({ sideChat: true }, "sidechat")).toBe(true);
    expect(isSessionVisibleInFilter({}, "sidechat")).toBe(false);
    expect(isSessionVisibleInFilter({ sideChat: true }, "all")).toBe(false);
    expect(isSessionVisibleInFilter({ sideChat: false }, "all")).toBe(true);
  });
});
