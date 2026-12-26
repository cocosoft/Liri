/**
 * Phase 2.4：工作区只读文件面板（列表 → 点击文件 → 文本预览）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const listMock = vi.hoisted(() => vi.fn());
const readMock = vi.hoisted(() => vi.fn());
const readBytesMock = vi.hoisted(() => vi.fn());
const changesMock = vi.hoisted(() =>
  vi.fn(async () => ({ path: "", version: "v1", changed: false, truncated: false })),
);
vi.mock("@/services/workspaceFilesService", () => ({
  workspaceFilesService: {
    list: listMock,
    read: readMock,
    readBytes: readBytesMock,
    changes: changesMock,
  },
  WorkspaceFilesError: class extends Error {},
}));

import { ProjectWorkspaceFilesPanel } from "../ProjectWorkspaceFilesPanel";

describe("ProjectWorkspaceFilesPanel", () => {
  beforeEach(() => {
    listMock.mockReset();
    readMock.mockReset();
    readBytesMock.mockReset();
    changesMock.mockClear();
  });

  it("加载目录，点击文件后展示文本预览", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [
        { name: "src", kind: "directory" },
        { name: "README.md", kind: "file" },
      ],
      truncated: false,
    });
    readMock.mockResolvedValue({
      absolutePath: "/ws/README.md",
      version: "v1",
      bytes: 6,
      offset: 1,
      text: "hello",
      lines: 1,
      eof: true,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);

    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    fireEvent.click(screen.getByText("README.md"));

    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
    expect(readMock).toHaveBeenCalledWith("s1", "README.md", { offset: 1 });
    expect(screen.getByText("1")).toBeTruthy();
  });

  it("跳转到指定行时以 offset 重新读取并更新行号", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "a.ts", kind: "file" }],
      truncated: false,
    });
    readMock
      .mockResolvedValueOnce({
        absolutePath: "/ws/a.ts",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "line1\nline2",
        lines: 2,
        eof: false,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/a.ts",
        version: "v1",
        bytes: 10,
        offset: 10,
        text: "line10",
        lines: 1,
        eof: true,
      });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
    fireEvent.click(screen.getByText("a.ts"));
    await waitFor(() => expect(screen.getByText("line1")).toBeTruthy());
    expect(screen.getByText("projects.filesMoreLines")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("projects.filesJumpLine"), {
      target: { value: "10" },
    });
    fireEvent.click(screen.getByText("projects.filesJump"));
    await waitFor(() => expect(screen.getByText("line10")).toBeTruthy());
    expect(readMock).toHaveBeenLastCalledWith("s1", "a.ts", { offset: 10 });
    expect(screen.getByText("10")).toBeTruthy();
  });

  it("进入子目录时带路径重新列举", async () => {
    listMock
      .mockResolvedValueOnce({
        path: "",
        entries: [{ name: "src", kind: "directory" }],
        truncated: false,
      })
      .mockResolvedValueOnce({
        path: "src",
        entries: [{ name: "a.ts", kind: "file" }],
        truncated: false,
      });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("src")).toBeTruthy());
    fireEvent.click(screen.getByText("src"));

    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
    expect(listMock).toHaveBeenLastCalledWith("s1", "src");
  });

  it("无 sessionId 时显示空态", () => {
    render(<ProjectWorkspaceFilesPanel sessionId={null} />);
    expect(screen.getByText("projects.filesNoSession")).toBeTruthy();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("点击图片文件 ⇒ readBytes 并以 data URL 预览", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "logo.png", kind: "file" }],
      truncated: false,
    });
    readBytesMock.mockResolvedValue({
      absolutePath: "/ws/logo.png",
      version: "v1",
      bytes: 8,
      offset: 0,
      eof: true,
      encoding: "base64",
      dataBase64: "iVBORw0KGgo=",
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("logo.png")).toBeTruthy());
    fireEvent.click(screen.getByText("logo.png"));

    await waitFor(() =>
      expect(readBytesMock).toHaveBeenCalledWith("s1", "logo.png"),
    );
    const img = screen.getByRole("img", { name: "logo.png" });
    expect(img.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(readMock).not.toHaveBeenCalled();
  });

  it("刷新按钮重新列举当前目录", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "README.md", kind: "file" }],
      truncated: false,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("projects.filesRefresh"));
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
  });
});
