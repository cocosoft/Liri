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
vi.mock("@/services/projectService", () => ({
  listProjectWorktrees: listMock,
  handoffProjectWorktree: handoffMock,
  removeProjectWorktree: removeMock,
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
      },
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
    expect(screen.getByText("test")).toBeTruthy();

    fireEvent.click(screen.getByText("projects.worktreeHandoff"));
    await waitFor(() =>
      expect(handoffMock).toHaveBeenCalledWith("p1", "/wt"),
    );
    expect(await screen.findByText("已移交主项目")).toBeTruthy();

    fireEvent.click(screen.getByText("projects.worktreeRemove"));
    await waitFor(() => expect(removeMock).toHaveBeenCalledWith("p1", "/wt"));

    fireEvent.click(screen.getByText("projects.worktreeSnapshotRemove"));
    await waitFor(() =>
      expect(removeMock).toHaveBeenCalledWith("p1", "/wt", { snapshot: true }),
    );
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
});
