import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionTabBar from "../components/ChatArea/SessionTabBar";
import { useSessionStore } from "../stores/sessionStore";
import { resetSessionTabsForTest } from "../stores/sessionTabsStore";

function session(partial: Record<string, unknown>) {
  return {
    id: "p1",
    title: "父会话",
    createdAt: "2026-12-27T00:00:00Z",
    updatedAt: "2026-12-27T00:00:00Z",
    messageCount: 1,
    roundCount: 1,
    ...partial,
  } as never;
}

describe("SessionTabBar（Issue #55）", () => {
  const switchSession = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    resetSessionTabsForTest();
    switchSession.mockClear();
    useSessionStore.setState({
      sessions: [
        session({ id: "p1", title: "父会话" }),
        session({
          id: "s1",
          title: "侧边对话",
          sideChat: true,
          parentSessionId: "p1",
        }),
      ],
      currentSession: session({
        id: "s1",
        title: "侧边对话",
        sideChat: true,
        parentSessionId: "p1",
      }),
      switchSession,
    } as never);
  });

  it("当前为 sidechat 时自动展示父/子标签，点击父标签切换会话", async () => {
    render(<SessionTabBar />);
    await waitFor(() =>
      expect(screen.getByTestId("session-tab-bar")).toBeTruthy()
    );
    expect(screen.getByTestId("session-tab-p1")).toBeTruthy();
    expect(screen.getByTestId("session-tab-s1")).toBeTruthy();

    fireEvent.click(screen.getByTestId("session-tab-p1"));
    expect(switchSession).toHaveBeenCalledWith("p1");
  });

  it("关闭当前 sidechat 标签后移除该标签并回退父标签", async () => {
    render(<SessionTabBar />);
    await waitFor(() =>
      expect(screen.getByTestId("session-tab-s1")).toBeTruthy()
    );
    fireEvent.click(screen.getByTestId("session-tab-close-s1"));
    expect(switchSession).toHaveBeenCalledWith("p1");
    await waitFor(() =>
      expect(screen.queryByTestId("session-tab-s1")).toBeNull()
    );
    expect(screen.getByTestId("session-tab-p1")).toBeTruthy();
  });
});
