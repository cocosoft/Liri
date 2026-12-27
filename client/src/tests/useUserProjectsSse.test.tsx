/**
 * Phase 4.4：项目目录变更 SSE 通知触发共享目录刷新（多窗口同步）。
 */
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

const handlers = new Map<string, (data: unknown) => void>();
const onMock = vi.hoisted(() =>
  vi.fn((event: string, handler: (data: unknown) => void) => {
    handlers.set(event, handler);
  }),
);
const offMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/sseService", () => ({
  sseService: { on: onMock, off: offMock },
}));

const listProjectsMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/projectService", () => ({
  listProjects: listProjectsMock,
}));

const storeState = {
  worktrees: {},
  chatSessions: [],
  createWorkspace: vi.fn(),
  updateWorkspace: vi.fn(),
};
vi.mock("@/stores/root-store", () => {
  const useRootStore = (selector: (s: typeof storeState) => unknown) =>
    selector(storeState);
  (useRootStore as unknown as { getState: () => typeof storeState }).getState =
    () => storeState;
  return { useRootStore };
});

import { useUserProjects } from "@/hooks/useUserProjects";

const project = (id: string) => ({
  id,
  name: id,
  sandboxPath: `E:/tmp/${id}`,
  status: "active" as const,
});

describe("useUserProjects — project:changed SSE", () => {
  it("订阅 project:changed 并在事件到达时刷新目录；卸载时退订", async () => {
    listProjectsMock
      .mockResolvedValueOnce([project("p1")])
      .mockResolvedValueOnce([project("p1"), project("p2")]);
    onMock.mockClear();
    offMock.mockClear();

    const { result, unmount } = renderHook(() => useUserProjects());
    await waitFor(() => expect(result.current.projects.length).toBe(1));
    expect(onMock).toHaveBeenCalledWith(
      "project:changed",
      expect.any(Function),
    );
    expect(onMock).toHaveBeenCalledWith(
      "session:created",
      expect.any(Function),
    );
    expect(onMock).toHaveBeenCalledWith(
      "session:deleted",
      expect.any(Function),
    );

    const handler = handlers.get("project:changed");
    expect(handler).toBeTruthy();
    handler!(null);
    await waitFor(() => expect(result.current.projects.length).toBe(2));

    unmount();
    expect(offMock).toHaveBeenCalledWith("project:changed", handler);
    expect(offMock).toHaveBeenCalledWith(
      "session:created",
      handlers.get("session:created"),
    );
    expect(offMock).toHaveBeenCalledWith(
      "session:deleted",
      handlers.get("session:deleted"),
    );
  });
});
