import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const listMock = vi.hoisted(() => vi.fn());
const handoffMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, message: "已移交主项目" })),
);
const removeMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, message: "工作树已清理" })),
);
const runActionMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, ran: true, message: "Action \"test\" 执行成功" })),
);
const sseMock = vi.hoisted(() => {
  const handlers = new Map<
    string,
    (data: Record<string, unknown>) => void
  >();
  return {
    handlers,
    on: vi.fn(
      (event: string, handler: (data: Record<string, unknown>) => void) => {
        handlers.set(event, handler);
      },
    ),
    off: vi.fn(
      (event: string, handler: (data: Record<string, unknown>) => void) => {
        if (handlers.get(event) === handler) handlers.delete(event);
      },
    ),
  };
});
vi.mock("@/services/sseService", () => ({
  sseService: { on: sseMock.on, off: sseMock.off },
}));
vi.mock("@/services/projectService", () => ({
  listProjectWorktrees: listMock,
  handoffProjectWorktree: handoffMock,
  removeProjectWorktree: removeMock,
  runProjectWorktreeAction: runActionMock,
}));

import { ProjectWorktreesPanel } from "../ProjectWorktreesPanel";

describe("ProjectWorktreesPanel", () => {
  it("展示 Local/Worktree 列表、分支与 dirty 徽标", async () => {
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: true,
        cleanup: true,
        actions: ["test"],
        retainWorktrees: true,
        lastRun: {
          worktreePath: "/repo",
          phase: "setup",
          ok: true,
          finishedAt: 1,
        },
        lastRuns: [
          {
            worktreePath: "/repo",
            phase: "setup",
            ok: true,
            finishedAt: 1,
          },
          {
            worktreePath: "/wt",
            phase: "cleanup",
            ok: false,
            reason: "script_failed",
            finishedAt: 2,
          },
        ],
      },
      snapshots: [
        {
          hash: "deadbeef12345678",
          subject: "snapshot: worktree wt before cleanup",
          committedAt: "2026-12-27T00:00:00.000Z",
        },
      ],
      cleanupHistory: [
        {
          worktreePath: "/wt",
          status: "retained",
          reason: "retained_by_config",
          recordedAt: 1700000000000,
        },
        {
          worktreePath: "/other",
          status: "removed",
          snapshot: "cafebabe12345678",
          recordedAt: 1699999999000,
        },
      ],
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567890abcdef",
          isMain: true,
          exists: true,
          dirty: false,
        },
        {
          path: "/wt",
          branch: "feat",
          head: "abcdef1234567890",
          isMain: false,
          exists: true,
          dirty: true,
        },
      ],
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("main")).toBeTruthy());
    expect(screen.getByText("projects.worktreeLocal")).toBeTruthy();
    expect(screen.getByText("projects.worktreeLabel")).toBeTruthy();
    expect(screen.getByText("feat")).toBeTruthy();
    expect(screen.getByText("projects.worktreeDirty")).toBeTruthy();
    expect(screen.getByText("projects.worktreeEnvConfigured")).toBeTruthy();
    expect(screen.getByText("projects.worktreeEnvLastRun")).toBeTruthy();
    expect(screen.getByText("projects.worktreeEnvRetain")).toBeTruthy();
    expect(screen.getByText("projects.worktreeSnapshotsTitle")).toBeTruthy();
    expect(screen.getByText("deadbeef")).toBeTruthy();
    expect(
      screen.getByText("snapshot: worktree wt before cleanup"),
    ).toBeTruthy();
    expect(screen.getByText("projects.worktreeCleanupHistoryTitle")).toBeTruthy();
    expect(screen.getByText("projects.worktreeCleanupRetained")).toBeTruthy();
    expect(screen.getByText("projects.worktreeCleanupRemoved")).toBeTruthy();
    expect(screen.getByText("retained_by_config")).toBeTruthy();
    expect(screen.getByText("cafebabe")).toBeTruthy();
    expect(screen.getByText("other")).toBeTruthy();
    expect(screen.getByText("test")).toBeTruthy();
    expect(
      screen.getAllByText("projects.worktreeEnvLastRunRow").length,
    ).toBe(2);
    expect(screen.getByText(/script_failed/)).toBeTruthy();

    fireEvent.click(screen.getByText("projects.worktreeHandoff"));
    await waitFor(() =>
      expect(handoffMock).toHaveBeenCalledWith("p1", "/wt"),
    );
    expect(await screen.findByText("已移交主项目")).toBeTruthy();

    expect(screen.getByText("repo")).toBeTruthy();

    fireEvent.click(screen.getByText("projects.worktreeRemove"));
    expect(screen.getByText("projects.worktreeRemoveConfirmTitle")).toBeTruthy();
    expect(screen.getAllByText(/\/wt/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/feat/).length).toBeGreaterThan(0);
    expect(removeMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("projects.worktreeRemoveCancel"));
    expect(removeMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("projects.worktreeRemove"));
    fireEvent.click(screen.getByText("projects.worktreeRemoveConfirmAction"));
    await waitFor(() => expect(removeMock).toHaveBeenCalledWith("p1", "/wt"));

    fireEvent.click(screen.getByText("projects.worktreeSnapshotRemove"));
    fireEvent.click(screen.getByText("projects.worktreeRemoveConfirmAction"));
    await waitFor(() =>
      expect(removeMock).toHaveBeenCalledWith("p1", "/wt", { snapshot: true }),
    );
  });

  it("lastRun 工作树路径缺失/user 列表未匹配时仍有可读兜底", async () => {
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: true,
        cleanup: false,
        actions: [],
        retainWorktrees: false,
        lastRun: {
          worktreePath: "",
          phase: "setup",
          ok: false,
          reason: "script_failed",
          finishedAt: 1,
        },
      },
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: false,
        },
      ],
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() =>
      expect(
        screen.getByText("projects.worktreeEnvLastRunUnknown"),
      ).toBeTruthy(),
    );
    expect(screen.getByText(/script_failed/)).toBeTruthy();
  });

  it("页面隐藏时跳过刷新，恢复可见后触发刷新并做在途保护", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "hidden",
    );
    let hidden = true;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    try {
      listMock.mockClear();
      listMock.mockResolvedValue({
        projectId: "p1",
        repoPath: "/repo",
        isGitRepo: true,
        worktrees: [
          {
            path: "/repo",
            branch: "main",
            head: "1234567",
            isMain: true,
            exists: true,
            dirty: false,
          },
        ],
      });
      render(<ProjectWorktreesPanel projectId="p1" />);
      await waitFor(() => expect(screen.getByText("main")).toBeTruthy());
      expect(listMock).toHaveBeenCalledTimes(1);

      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(listMock).toHaveBeenCalledTimes(1);

      let resolveSecond!: (value: unknown) => void;
      listMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(listMock).toHaveBeenCalledTimes(2);

      resolveSecond({
        projectId: "p1",
        repoPath: "/repo",
        isGitRepo: true,
        worktrees: [
          {
            path: "/repo",
            branch: "main",
            head: "1234567",
            isMain: true,
            exists: true,
            dirty: false,
          },
        ],
      });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, "hidden", originalDescriptor);
      } else {
        delete (document as unknown as { hidden?: boolean }).hidden;
      }
    }
  });

  it("移交冲突时展示错误与 diff", async () => {
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      worktrees: [
        {
          path: "/wt",
          branch: "feat",
          head: "abcdef12",
          isMain: false,
          exists: true,
          dirty: true,
        },
      ],
    });
    handoffMock.mockResolvedValueOnce({
      ok: false,
      message: "回灌失败",
      error: "git apply failed",
      diff: "diff --git a/README.md b/README.md\n+worktree change",
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("feat")).toBeTruthy());
    fireEvent.click(screen.getByText("projects.worktreeHandoff"));
    expect(await screen.findByText("git apply failed")).toBeTruthy();
    expect(screen.getByText(/worktree change/)).toBeTruthy();
  });

  it("运行环境 action：成功刷新列表，失败展示错误", async () => {
    listMock.mockClear();
    runActionMock.mockReset();
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: false,
        cleanup: false,
        actions: ["test"],
        retainWorktrees: false,
      },
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: false,
        },
      ],
    });
    runActionMock.mockResolvedValueOnce({
      ok: true,
      ran: true,
      message: "Action \"test\" 执行成功",
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("▶ test")).toBeTruthy());
    fireEvent.click(screen.getByText("▶ test"));
    await waitFor(() =>
      expect(runActionMock).toHaveBeenCalledWith("p1", "/repo", "test"),
    );
    expect(await screen.findByText("Action \"test\" 执行成功")).toBeTruthy();

    runActionMock.mockResolvedValueOnce({
      ok: false,
      ran: false,
      reason: "untrusted",
      message: "工作区未受信，已跳过执行 action",
    });
    fireEvent.click(screen.getByText("▶ test"));
    expect(
      await screen.findByText("工作区未受信，已跳过执行 action"),
    ).toBeTruthy();
  });

  it("刷新失败保留已有工作树并展示错误，成功刷新后清除", async () => {
    listMock.mockClear();
    const payload = {
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: false,
        cleanup: false,
        actions: ["test"],
        retainWorktrees: false,
      },
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: false,
        },
      ],
    };
    listMock.mockResolvedValueOnce(payload);
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("main")).toBeTruthy());

    listMock.mockRejectedValueOnce(new Error("refresh boom"));
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(screen.getByText("refresh boom")).toBeTruthy());
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("▶ test")).toBeTruthy();

    listMock.mockResolvedValueOnce(payload);
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(screen.queryByText("refresh boom")).toBeNull());
    expect(screen.getByText("main")).toBeTruthy();
  });

  it("首次加载失败显示整页错误", async () => {
    listMock.mockClear();
    listMock.mockRejectedValueOnce(new Error("initial boom"));
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("initial boom")).toBeTruthy());
    expect(screen.queryByText("main")).toBeNull();
  });

  it("Windows 路径分隔符/大小写归一后匹配行内 lastRun", async () => {
    listMock.mockClear();
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "C:/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: false,
        cleanup: false,
        actions: [],
        retainWorktrees: false,
        lastRuns: [
          {
            worktreePath: "C:\\repo\\wt\\",
            phase: "setup",
            ok: false,
            reason: "script_failed",
            finishedAt: 2,
          },
          {
            worktreePath: "C:/other/different",
            phase: "cleanup",
            ok: true,
            finishedAt: 1,
          },
        ],
      },
      worktrees: [
        {
          path: "C:/repo/wt",
          branch: "feat",
          head: "abcdef12",
          isMain: false,
          exists: true,
          dirty: false,
        },
        {
          path: "C:/other/path",
          branch: "other",
          head: "12345678",
          isMain: false,
          exists: true,
          dirty: false,
        },
      ],
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("feat")).toBeTruthy());
    expect(screen.getAllByText("projects.worktreeEnvLastRunRow").length).toBe(1);
    expect(screen.getByText(/script_failed/)).toBeTruthy();
  });

  it("多行动作输出保留换行并具备滚动样式", async () => {
    listMock.mockClear();
    runActionMock.mockReset();
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      environment: {
        configured: true,
        setup: false,
        cleanup: false,
        actions: ["test"],
        retainWorktrees: false,
      },
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: false,
        },
      ],
    });
    runActionMock.mockResolvedValueOnce({
      ok: false,
      ran: true,
      reason: "script_failed",
      message: "Action \"test\" 执行失败\nline-one\nline-two",
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("▶ test")).toBeTruthy());
    fireEvent.click(screen.getByText("▶ test"));
    const message = await screen.findByText(/Action "test" 执行失败/);
    expect(message.textContent).toContain("\nline-one\nline-two");
    expect(message.className).toContain("whitespace-pre-wrap");
    expect(message.className).toContain("overflow-auto");
  });

  it("收到 SSE 工作树变更事件时刷新本项目，忽略其他项目并卸载退订", async () => {
    listMock.mockClear();
    sseMock.on.mockClear();
    sseMock.off.mockClear();
    sseMock.handlers.clear();
    const payload = {
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: false,
        },
      ],
    };
    listMock.mockResolvedValue(payload);
    const { unmount } = render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("main")).toBeTruthy());
    expect(sseMock.on).toHaveBeenCalledWith(
      "project:worktrees_changed",
      expect.any(Function),
    );
    const handler = sseMock.handlers.get("project:worktrees_changed");
    expect(handler).toBeTruthy();
    handler!({ projectId: "other" });
    await Promise.resolve();
    expect(listMock).toHaveBeenCalledTimes(1);

    handler!({ projectId: "p1" });
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    unmount();
    expect(sseMock.off).toHaveBeenCalledWith(
      "project:worktrees_changed",
      handler,
    );
  });

  it("非 git 仓库 ⇒ 空态", async () => {
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/tmp",
      isGitRepo: false,
      worktrees: [],
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() =>
      expect(screen.getByText("projects.worktreesEmpty")).toBeTruthy(),
    );
  });

  it("dirty=null（git 状态未知）⇒ 显示状态未知徽标（#1890）", async () => {
    listMock.mockResolvedValue({
      projectId: "p1",
      repoPath: "/repo",
      isGitRepo: true,
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "1234567",
          isMain: true,
          exists: true,
          dirty: null,
          dirtyError: "git status failed",
        },
      ],
    });
    render(<ProjectWorktreesPanel projectId="p1" />);
    await waitFor(() => expect(screen.getByText("main")).toBeTruthy());
    expect(
      screen.getByText("projects.worktreeDirtyUnknown"),
    ).toBeTruthy();
    expect(screen.queryByText("projects.worktreeDirty")).toBeNull();
  });
});
