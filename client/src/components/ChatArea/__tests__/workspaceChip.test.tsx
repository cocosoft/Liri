/**
 * 2026-12-05（会话工作目录显示与修改）：头部目录 chip 的三态与修改入口。
 *
 * 契约：
 * - `session` / `project` 来源显示目录名；`bare-default` 显示「默认目录（未指定）」；
 * - `missing` 显示警示；
 * - 流式中 / 严格边界会话禁用修改；
 * - 「更改目录…」选中后写 `workspace_path`，成功后重取快照。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { SessionWorkspaceInfo } from "@/types";

const { getWorkspaceInfo, updateSessionMeta, openDialog, listProjectWorktrees } =
  vi.hoisted(() => ({
    getWorkspaceInfo: vi.fn(),
    updateSessionMeta: vi.fn(),
    openDialog: vi.fn(),
    listProjectWorktrees: vi.fn(),
  }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/services/directoryPickerService", () => ({
  directoryPickerService: { list: vi.fn(), createDirectory: vi.fn() },
}));
vi.mock("@/services/sessionService", () => ({
  sessionService: { getWorkspaceInfo, updateSessionMeta },
}));
vi.mock("@/services/sseService", () => ({
  sseService: { on: vi.fn(), off: vi.fn() },
}));
vi.mock("@/services/projectService", () => ({
  listProjectWorktrees,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/stores/chat", () => ({
  useChatStore: (selector: (state: { isStreaming: boolean }) => unknown) =>
    selector({ isStreaming: false }),
}));
vi.mock("@/stores/sessionStore", () => ({
  useSessionStore: {
    getState: () => ({ currentSession: { id: "sess-1" } }),
  },
}));
vi.mock("@/stores/toastStore", () => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}));

import WorkspaceChip from "../WorkspaceChip";

const base: SessionWorkspaceInfo = {
  effectiveCwd: "E:\\projects\\demo",
  source: "session",
  configuredWorkspace: "E:\\projects\\demo",
  projectId: null,
  roots: ["E:\\projects\\demo"],
  status: "ok",
  strict: false,
  isStreaming: false,
};

beforeEach(() => {
  getWorkspaceInfo.mockReset();
  updateSessionMeta.mockReset();
  openDialog.mockReset();
  listProjectWorktrees.mockReset();
  listProjectWorktrees.mockResolvedValue({ worktrees: [] });
});

describe("WorkspaceChip：目录可见性", () => {
  it("会话自定义目录 ⇒ 只显示目录名（完整路径在 title / 浮层）", async () => {
    getWorkspaceInfo.mockResolvedValue(base);
    render(<WorkspaceChip sessionId="sess-1" />);
    expect(await screen.findByText("demo")).toBeTruthy();
    expect(screen.getByRole("button").getAttribute("title")).toContain(
      "E:\\projects\\demo",
    );
  });

  it("默认兜底目录 ⇒ 「默认目录（未指定）」，不冒充会话自定义", async () => {
    getWorkspaceInfo.mockResolvedValue({
      ...base,
      effectiveCwd: "E:\\PY_APP",
      source: "bare-default",
      configuredWorkspace: null,
    });
    render(<WorkspaceChip sessionId="sess-1" />);
    expect(
      await screen.findByText("chat.workspaceChip.sourceBare"),
    ).toBeTruthy();
  });

  it("项目会话 cwd 命中 linked worktree ⇒ 显示 Worktree 标识", async () => {
    getWorkspaceInfo.mockResolvedValue({ ...base, projectId: "proj_1" });
    listProjectWorktrees.mockResolvedValue({
      worktrees: [{ path: "E:\\projects\\demo", isMain: false }],
    });
    render(<WorkspaceChip sessionId="sess-1" />);
    expect(
      await screen.findByText("chat.workspaceChip.kindWorktree"),
    ).toBeTruthy();
  });

  it("目录不存在 ⇒ 显示警示；浮层给出状态", async () => {
    getWorkspaceInfo.mockResolvedValue({ ...base, status: "missing" });
    render(<WorkspaceChip sessionId="sess-1" />);
    const chip = await screen.findByRole("button");
    expect(chip.textContent).toContain("⚠️");
    fireEvent.click(chip);
    expect(screen.getByText("chat.workspaceChip.missing")).toBeTruthy();
  });
});

describe("WorkspaceChip：修改入口", () => {
  it("选中目录 ⇒ 写 workspace_path 并重取快照", async () => {
    getWorkspaceInfo.mockResolvedValue(base);
    updateSessionMeta.mockResolvedValue(true);
    openDialog.mockResolvedValue("E:\\projects\\next");
    render(<WorkspaceChip sessionId="sess-1" />);
    fireEvent.click(await screen.findByRole("button"));
    fireEvent.click(screen.getByText("chat.workspaceChip.change"));
    await waitFor(() =>
      expect(updateSessionMeta).toHaveBeenCalledWith("sess-1", {
        workspacePath: "E:\\projects\\next",
      }),
    );
    expect(getWorkspaceInfo).toHaveBeenCalledTimes(2);
  });

  it("项目会话可「恢复跟随项目目录」⇒ workspace_path: null", async () => {
    getWorkspaceInfo.mockResolvedValue({
      ...base,
      projectId: "proj_1",
    });
    updateSessionMeta.mockResolvedValue(true);
    render(<WorkspaceChip sessionId="sess-1" />);
    fireEvent.click(await screen.findByRole("button"));
    fireEvent.click(screen.getByText("chat.workspaceChip.restoreProject"));
    await waitFor(() =>
      expect(updateSessionMeta).toHaveBeenCalledWith("sess-1", {
        workspacePath: null,
      }),
    );
  });

  it("流式中 ⇒ 修改按钮禁用并给出原因", async () => {
    getWorkspaceInfo.mockResolvedValue({ ...base, isStreaming: true });
    render(<WorkspaceChip sessionId="sess-1" />);
    fireEvent.click(await screen.findByRole("button"));
    const change = screen.getByText("chat.workspaceChip.change");
    expect((change as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText("chat.workspaceChip.streamingDisabled"),
    ).toBeTruthy();
  });

  it("严格边界会话 ⇒ 只读（锁图标 + 修改禁用）", async () => {
    getWorkspaceInfo.mockResolvedValue({ ...base, strict: true });
    render(<WorkspaceChip sessionId="sess-1" />);
    const chip = await screen.findByRole("button");
    expect(chip.textContent).toContain("🔒");
    fireEvent.click(chip);
    expect(
      (screen.getByText("chat.workspaceChip.change") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText("chat.workspaceChip.strictDisabled")).toBeTruthy();
  });
});
