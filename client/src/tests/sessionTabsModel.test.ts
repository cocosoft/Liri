import { describe, expect, it } from "vitest";
import {
  closeSessionTab,
  ensureSideChatTabs,
  upsertSessionTab,
  type SessionTab,
} from "../utils/sessionTabsModel";

describe("sessionTabsModel（Issue #55）", () => {
  it("upsert 去重并更新标题/类型，不改变已有顺序", () => {
    const tabs: SessionTab[] = [
      { sessionId: "p1", title: "父会话", kind: "main" },
    ];
    const next = upsertSessionTab(tabs, {
      sessionId: "p1",
      title: "父会话（新）",
      kind: "main",
    });
    expect(next).toHaveLength(1);
    expect(next[0]?.title).toBe("父会话（新）");

    const added = upsertSessionTab(next, {
      sessionId: "s1",
      title: "侧边对话",
      kind: "sidechat",
      parentSessionId: "p1",
    });
    expect(added.map((t) => t.sessionId)).toEqual(["p1", "s1"]);
  });

  it("ensureSideChatTabs 为 sidechat 自动补齐父标签且不重复", () => {
    const tabs = ensureSideChatTabs([], {
      child: {
        id: "s1",
        title: "侧边对话",
        parentSessionId: "p1",
      },
      parent: { id: "p1", title: "父会话" },
    });
    expect(tabs.map((t) => t.sessionId)).toEqual(["p1", "s1"]);
    expect(tabs[0]).toMatchObject({ kind: "main", title: "父会话" });
    expect(tabs[1]).toMatchObject({
      kind: "sidechat",
      parentSessionId: "p1",
    });

    const again = ensureSideChatTabs(tabs, {
      child: {
        id: "s1",
        title: "侧边对话",
        parentSessionId: "p1",
      },
      parent: { id: "p1", title: "父会话" },
    });
    expect(again.map((t) => t.sessionId)).toEqual(["p1", "s1"]);
  });

  it("关闭当前 sidechat 标签回退父标签，关闭非当前标签不切换", () => {
    const tabs: SessionTab[] = [
      { sessionId: "p1", title: "父会话", kind: "main" },
      {
        sessionId: "s1",
        title: "侧边对话",
        kind: "sidechat",
        parentSessionId: "p1",
      },
    ];
    const closedActive = closeSessionTab(tabs, "s1", "s1");
    expect(closedActive.tabs.map((t) => t.sessionId)).toEqual(["p1"]);
    expect(closedActive.nextActiveSessionId).toBe("p1");

    const closedOther = closeSessionTab(tabs, "s1", "p1");
    expect(closedOther.tabs.map((t) => t.sessionId)).toEqual(["p1"]);
    expect(closedOther.nextActiveSessionId).toBeUndefined();
  });
});
