import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionTabBar from "../components/ChatArea/SessionTabBar";
import { useSessionStore } from "../stores/sessionStore";
import { resetSessionTabsForTest } from "../stores/sessionTabsStore";
import { sessionService } from "../services/sessionService";
import { sseService } from "../services/sseService";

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
  const loadSessions = vi.fn().mockResolvedValue(undefined);
  const archiveUnusedSpy = vi.spyOn(
    sessionService,
    "archiveUnusedSideChat"
  );

  beforeEach(() => {
    resetSessionTabsForTest();
    switchSession.mockClear();
    loadSessions.mockClear();
    archiveUnusedSpy.mockReset();
    archiveUnusedSpy.mockResolvedValue({ archived: true, reason: "unused" });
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
      loadSessions,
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
    // Issue #388：关闭 sidechat 标签触发未使用归档 API，归档成功后刷新列表
    await waitFor(() =>
      expect(archiveUnusedSpy).toHaveBeenCalledWith("s1")
    );
    await waitFor(() => expect(loadSessions).toHaveBeenCalled());
  });

  it("关闭主会话标签不触发 sidechat 归档", async () => {
    render(<SessionTabBar />);
    await waitFor(() =>
      expect(screen.getByTestId("session-tab-p1")).toBeTruthy()
    );
    fireEvent.click(screen.getByTestId("session-tab-close-p1"));
    await waitFor(() =>
      expect(screen.queryByTestId("session-tab-p1")).toBeNull()
    );
    expect(archiveUnusedSpy).not.toHaveBeenCalled();
  });

  it("Issue #1693：归档 SSE 移除对应标签，当前 sidechat 归档回退父会话；取消归档忽略", async () => {
    const onSpy = vi.spyOn(sseService, "on");
    const offSpy = vi.spyOn(sseService, "off");
    try {
      const { unmount } = render(<SessionTabBar />);
      await waitFor(() =>
        expect(screen.getByTestId("session-tab-s1")).toBeTruthy()
      );
      const metaHandler = onSpy.mock.calls.find(
        ([event]) => event === "session:meta_updated"
      )?.[1] as ((data: unknown) => void) | undefined;
      expect(metaHandler).toBeTypeOf("function");

      act(() =>
        metaHandler?.({
          id: "s1",
          archivedAt: "2026-12-28T02:00:00.000Z",
        })
      );
      await waitFor(() =>
        expect(screen.queryByTestId("session-tab-s1")).toBeNull()
      );
      expect(screen.getByTestId("session-tab-p1")).toBeTruthy();
      expect(switchSession).toHaveBeenCalledWith("p1");

      act(() => metaHandler?.({ id: "p1", archivedAt: null }));
      expect(screen.getByTestId("session-tab-p1")).toBeTruthy();

      unmount();
      expect(
        offSpy.mock.calls.some(([event]) => event === "session:meta_updated")
      ).toBe(true);
    } finally {
      onSpy.mockRestore();
      offSpy.mockRestore();
    }
  });

  it("Issue #1224：会话删除/清空 SSE 清理持久化标签", async () => {
    const onSpy = vi.spyOn(sseService, "on");
    const offSpy = vi.spyOn(sseService, "off");
    try {
      render(<SessionTabBar />);
      await waitFor(() =>
        expect(screen.getByTestId("session-tab-p1")).toBeTruthy()
      );
      const deletedHandler = onSpy.mock.calls.find(
        ([event]) => event === "session:deleted"
      )?.[1] as ((data: unknown) => void) | undefined;
      const clearedHandler = onSpy.mock.calls.find(
        ([event]) => event === "session:cleared"
      )?.[1] as (() => void) | undefined;
      expect(deletedHandler).toBeTypeOf("function");
      expect(clearedHandler).toBeTypeOf("function");

      act(() => deletedHandler?.({ id: "p1" }));
      await waitFor(() =>
        expect(screen.queryByTestId("session-tab-p1")).toBeNull()
      );
      expect(screen.getByTestId("session-tab-s1")).toBeTruthy();

      act(() => clearedHandler?.());
      await waitFor(() =>
        expect(screen.queryByTestId("session-tab-bar")).toBeNull()
      );
    } finally {
      onSpy.mockRestore();
      offSpy.mockRestore();
    }
  });
});
