import { beforeEach, describe, expect, it } from "vitest";
import {
  closeSessionTab,
  ensureSideChatTabs,
  parsePersistedSessionTabs,
  serializeSessionTabs,
  upsertSessionTab,
  SESSION_TABS_STORAGE_KEY,
  type SessionTab,
} from "../utils/sessionTabsModel";
import {
  readPersistedSessionTabs,
  resetSessionTabsForTest,
  useSessionTabsStore,
} from "../stores/sessionTabsStore";

beforeEach(() => {
  resetSessionTabsForTest();
});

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

  it("持久化解析：合法项恢复、非法/损坏 JSON 过滤回退、去重并限量", () => {
    const tabs: SessionTab[] = [
      { sessionId: "p1", title: "父会话", kind: "main" },
      {
        sessionId: "s1",
        title: "侧边对话",
        kind: "sidechat",
        parentSessionId: "p1",
      },
    ];
    const raw = serializeSessionTabs(tabs);
    expect(parsePersistedSessionTabs(raw)).toEqual(tabs);

    expect(parsePersistedSessionTabs(null)).toEqual([]);
    expect(parsePersistedSessionTabs("{broken")).toEqual([]);
    expect(parsePersistedSessionTabs('{"not":"array"}')).toEqual([]);
    expect(
      parsePersistedSessionTabs(
        JSON.stringify([
          { sessionId: "ok", title: "OK", kind: "main" },
          { sessionId: "", title: "bad", kind: "main" },
          { sessionId: "bad-kind", title: "x", kind: "weird" },
          { sessionId: "ok", title: "dup", kind: "sidechat" },
          null,
        ])
      )
    ).toEqual([{ sessionId: "ok", title: "OK", kind: "main" }]);

    const many = Array.from({ length: 25 }, (_, i) => ({
      sessionId: `s${i}`,
      title: `t${i}`,
      kind: "sidechat" as const,
    }));
    expect(parsePersistedSessionTabs(JSON.stringify(many))).toHaveLength(20);
  });

  it("Issue #1724 超过 20 条标签保留最新 20 条，upsert 超限保护 sidechat 父标签", () => {
    const many: SessionTab[] = Array.from({ length: 25 }, (_, i) => ({
      sessionId: `s${i}`,
      title: `t${i}`,
      kind: "sidechat" as const,
    }));
    expect(
      parsePersistedSessionTabs(serializeSessionTabs(many)).map((t) => t.sessionId)
    ).toEqual(Array.from({ length: 20 }, (_, i) => `s${i + 5}`));

    const full: SessionTab[] = [
      { sessionId: "p1", title: "父会话", kind: "main" },
      ...Array.from({ length: 19 }, (_, i) => ({
        sessionId: `x${i}`,
        title: `x${i}`,
        kind: "sidechat" as const,
      })),
    ];
    const next = upsertSessionTab(full, {
      sessionId: "new-side",
      title: "新侧会话",
      kind: "sidechat",
      parentSessionId: "p1",
    });
    expect(next).toHaveLength(20);
    expect(next.map((t) => t.sessionId)).toContain("p1");
    expect(next.map((t) => t.sessionId)).toContain("new-side");
    expect(next.map((t) => t.sessionId)).not.toContain("x0");
    expect(next[next.length - 1]?.sessionId).toBe("new-side");
  });

  it("store 每次变更写回 localStorage，可从 storage 读取恢复", () => {
    useSessionTabsStore.getState().ensureSideChatTabs({
      child: { id: "s1", title: "侧边对话", parentSessionId: "p1" },
      parent: { id: "p1", title: "父会话" },
    });
    const stored = localStorage.getItem(SESSION_TABS_STORAGE_KEY);
    expect(stored).not.toBeNull();
    expect(parsePersistedSessionTabs(stored).map((t) => t.sessionId)).toEqual([
      "p1",
      "s1",
    ]);
    expect(readPersistedSessionTabs().map((t) => t.sessionId)).toEqual([
      "p1",
      "s1",
    ]);

    useSessionTabsStore.getState().closeTab("s1", "s1");
    expect(parsePersistedSessionTabs(localStorage.getItem(SESSION_TABS_STORAGE_KEY))).toEqual([
      { sessionId: "p1", title: "父会话", kind: "main" },
    ]);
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

  it("Issue #1211：仅剩 sidechat 标签且关闭当前激活标签 ⇒ 回退父会话", () => {
    const onlySidechat: SessionTab[] = [
      {
        sessionId: "s1",
        title: "侧边对话",
        kind: "sidechat",
        parentSessionId: "p1",
      },
    ];
    const closed = closeSessionTab(onlySidechat, "s1", "s1");
    expect(closed.tabs).toEqual([]);
    expect(closed.nextActiveSessionId).toBe("p1");
  });
});
