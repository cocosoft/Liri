/**
 * Phase 2.4：工作区只读文件面板（列表 → 点击文件 → 文本预览）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const listMock = vi.hoisted(() => vi.fn());
const readMock = vi.hoisted(() => vi.fn());
const readBytesMock = vi.hoisted(() => vi.fn());
const searchMock = vi.hoisted(() => vi.fn());
const changesMock = vi.hoisted(() =>
  vi.fn(async () => ({ path: "", version: "v1", changed: false, truncated: false })),
);
vi.mock("@/services/workspaceFilesService", () => ({
  workspaceFilesService: {
    list: listMock,
    read: readMock,
    readBytes: readBytesMock,
    search: searchMock,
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
    searchMock.mockReset();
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

  it("跳转行后高亮目标行，翻页清除高亮", async () => {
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
        text: "line1",
        lines: 1,
        eof: false,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/a.ts",
        version: "v1",
        bytes: 10,
        offset: 10,
        text: "line10\nline11",
        lines: 2,
        eof: false,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/a.ts",
        version: "v1",
        bytes: 10,
        offset: 12,
        text: "line12",
        lines: 1,
        eof: true,
      });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
    fireEvent.click(screen.getByText("a.ts"));
    await waitFor(() => expect(screen.getByText("line1")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("projects.filesJumpLine"), {
      target: { value: "10" },
    });
    fireEvent.click(screen.getByText("projects.filesJump"));
    await waitFor(() => expect(screen.getByText("line10")).toBeTruthy());
    expect(
      screen.getByText("line10").closest('[data-highlighted="true"]'),
    ).toBeTruthy();
    expect(
      screen.getByText("line11").closest('[data-highlighted="true"]'),
    ).toBeNull();

    fireEvent.click(screen.getByText("projects.filesNextPage"));
    await waitFor(() => expect(screen.getByText("line12")).toBeTruthy());
    expect(document.querySelector('[data-highlighted="true"]')).toBeNull();
  });

  it("搜索文件并直接预览，展示截断提示", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "README.md", kind: "file" }],
      truncated: false,
    });
    searchMock.mockResolvedValue({
      matches: [
        { path: "src/a.ts", kind: "file" },
        { path: "src", kind: "directory" },
      ],
      truncated: true,
    });
    readMock.mockResolvedValue({
      absolutePath: "/ws/src/a.ts",
      version: "v1",
      bytes: 5,
      offset: 1,
      text: "found",
      lines: 1,
      eof: true,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("projects.filesSearchPlaceholder"), {
      target: { value: "a" },
    });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() => expect(screen.getByText("src/a.ts")).toBeTruthy());
    expect(searchMock).toHaveBeenCalledWith("s1", "a");
    expect(screen.getByText("projects.filesSearchTruncated")).toBeTruthy();

    fireEvent.click(screen.getByText("src/a.ts"));
    await waitFor(() => expect(screen.getByText("found")).toBeTruthy());
    expect(readMock).toHaveBeenCalledWith("s1", "src/a.ts", { offset: 1 });
  });

  it("点击目录搜索结果进入目录，清空搜索回到浏览", async () => {
    listMock.mockImplementation(async (_sid: string, path?: string) =>
      path === "src"
        ? {
            path: "src",
            entries: [{ name: "a.ts", kind: "file" }],
            truncated: false,
          }
        : {
            path: "",
            entries: [{ name: "README.md", kind: "file" }],
            truncated: false,
          },
    );
    searchMock.mockResolvedValue({
      matches: [{ path: "src", kind: "directory" }],
      truncated: false,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("projects.filesSearchPlaceholder"), {
      target: { value: "src" },
    });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() => expect(screen.getByText("src")).toBeTruthy());
    fireEvent.click(screen.getByText("src"));
    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
    expect(listMock).toHaveBeenLastCalledWith("s1", "src");

    fireEvent.change(screen.getByLabelText("projects.filesSearchPlaceholder"), {
      target: { value: "src" },
    });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() =>
      expect(screen.queryByText("a.ts")).toBeNull(),
    );
    fireEvent.click(screen.getByText("projects.filesClearSearch"));
    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
  });

  it("搜索无结果与搜索失败态", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "README.md", kind: "file" }],
      truncated: false,
    });
    searchMock.mockResolvedValueOnce({ matches: [], truncated: false });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    const input = screen.getByLabelText("projects.filesSearchPlaceholder");
    fireEvent.change(input, { target: { value: "zzz" } });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() =>
      expect(screen.getByText("projects.filesSearchEmpty")).toBeTruthy(),
    );

    searchMock.mockRejectedValueOnce(new Error("search boom"));
    fireEvent.change(input, { target: { value: "boom" } });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() => expect(screen.getByText("search boom")).toBeTruthy());
  });

  it("文本预览支持上一页/下一页并同步禁用态", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "big.txt", kind: "file" }],
      truncated: false,
    });
    readMock
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "l1\nl2",
        lines: 2,
        eof: false,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 3,
        text: "l3\nl4",
        lines: 2,
        eof: true,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "l1\nl2",
        lines: 2,
        eof: false,
      });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("big.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("big.txt"));
    await waitFor(() => expect(screen.getByText("l1")).toBeTruthy());

    const prev = screen.getByText("projects.filesPrevPage") as HTMLButtonElement;
    const next = screen.getByText("projects.filesNextPage") as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    fireEvent.click(next);
    await waitFor(() => expect(screen.getByText("l3")).toBeTruthy());
    expect(readMock).toHaveBeenLastCalledWith("s1", "big.txt", { offset: 3 });
    expect(
      (screen.getByText("projects.filesNextPage") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByText("projects.filesPrevPage"));
    await waitFor(() => expect(screen.getByText("l1")).toBeTruthy());
    expect(readMock).toHaveBeenLastCalledWith("s1", "big.txt", { offset: 1 });
  });

  it("快速切换文件时旧读取响应不覆盖新预览", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [
        { name: "a.txt", kind: "file" },
        { name: "b.txt", kind: "file" },
      ],
      truncated: false,
    });
    let resolveA!: (value: unknown) => void;
    const pendingA = new Promise((resolve) => {
      resolveA = resolve;
    });
    readMock.mockImplementation((_sid: string, path: string) =>
      path === "a.txt"
        ? pendingA
        : Promise.resolve({
            absolutePath: "/ws/b.txt",
            version: "v1",
            bytes: 1,
            offset: 1,
            text: "content-B",
            lines: 1,
            eof: true,
          }),
    );

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("a.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("a.txt"));
    fireEvent.click(screen.getByText("b.txt"));
    await waitFor(() => expect(screen.getByText("content-B")).toBeTruthy());
    await act(async () => {
      resolveA({
        absolutePath: "/ws/a.txt",
        version: "v1",
        bytes: 1,
        offset: 1,
        text: "content-A",
        lines: 1,
        eof: true,
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("content-A")).toBeNull();
    expect(screen.getByText("content-B")).toBeTruthy();
  });

  it("旧请求失败或进入目录后返回不污染当前界面", async () => {
    listMock.mockImplementation(async (_sid: string, path?: string) =>
      path === "src"
        ? {
            path: "src",
            entries: [{ name: "inner.ts", kind: "file" }],
            truncated: false,
          }
        : {
            path: "",
            entries: [
              { name: "a.txt", kind: "file" },
              { name: "src", kind: "directory" },
            ],
            truncated: false,
          },
    );
    let rejectA!: (err: Error) => void;
    const pendingA = new Promise((_resolve, reject) => {
      rejectA = reject;
    });
    readMock.mockReturnValueOnce(pendingA);

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("a.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("a.txt"));
    fireEvent.click(screen.getByText("src"));
    await waitFor(() => expect(screen.getByText("inner.ts")).toBeTruthy());
    await act(async () => {
      rejectA(new Error("stale boom"));
      await Promise.resolve();
    });
    expect(screen.queryByText("stale boom")).toBeNull();
    expect(screen.getByText("inner.ts")).toBeTruthy();
  });

  it("搜索模式下刷新重跑当前搜索，变更轮询切回工作区根", async () => {
    listMock.mockImplementation(async (_sid: string, path?: string) =>
      path === "src"
        ? {
            path: "src",
            entries: [{ name: "a.ts", kind: "file" }],
            truncated: false,
          }
        : {
            path: "",
            entries: [{ name: "src", kind: "directory" }],
            truncated: false,
          },
    );
    searchMock.mockResolvedValue({
      matches: [{ path: "src/a.ts", kind: "file" }],
      truncated: false,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("src")).toBeTruthy());
    fireEvent.click(screen.getByText("src"));
    await waitFor(() => expect(screen.getByText("a.ts")).toBeTruthy());
    await waitFor(() =>
      expect(changesMock).toHaveBeenCalledWith("s1", "src", undefined),
    );
    changesMock.mockClear();

    fireEvent.change(screen.getByLabelText("projects.filesSearchPlaceholder"), {
      target: { value: "a" },
    });
    fireEvent.click(screen.getByText("projects.filesSearch"));
    await waitFor(() => expect(searchMock).toHaveBeenCalledWith("s1", "a"));
    await waitFor(() =>
      expect(changesMock).toHaveBeenCalledWith("s1", undefined, undefined),
    );
    expect(changesMock).not.toHaveBeenCalledWith("s1", "src", undefined);

    fireEvent.click(screen.getByLabelText("projects.filesRefresh"));
    await waitFor(() => expect(searchMock).toHaveBeenCalledTimes(2));
    expect(searchMock).toHaveBeenLastCalledWith("s1", "a");
  });

  it("页面隐藏时暂停 changes 轮询，恢复可见后立即轮询且带在途保护", async () => {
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
      listMock.mockResolvedValue({
        path: "",
        entries: [{ name: "README.md", kind: "file" }],
        truncated: false,
      });
      let resolveChanges!: (value: unknown) => void;
      changesMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveChanges = resolve;
          }),
      );

      render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
      await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
      expect(changesMock).not.toHaveBeenCalled();

      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(changesMock).toHaveBeenCalledTimes(1));
      // 在途期间再次触发可见性事件不得堆叠请求
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(changesMock).toHaveBeenCalledTimes(1);

      resolveChanges({
        path: "",
        version: "v2",
        changed: false,
        truncated: false,
      });
      await waitFor(() => expect(changesMock).toHaveBeenCalledTimes(1));
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, "hidden", originalDescriptor);
      } else {
        delete (document as unknown as { hidden?: boolean }).hidden;
      }
    }
  });

  it("翻页读取期间显示加载态并禁用翻页/跳转按钮", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "big.txt", kind: "file" }],
      truncated: false,
    });
    let resolveSecond!: (value: unknown) => void;
    readMock
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "l1\nl2",
        lines: 2,
        eof: false,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("big.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("big.txt"));
    await waitFor(() => expect(screen.getByText("l1")).toBeTruthy());

    const next = screen.getByText("projects.filesNextPage") as HTMLButtonElement;
    fireEvent.click(next);
    await waitFor(() =>
      expect(screen.getByText("projects.filesLoading")).toBeTruthy(),
    );
    expect(
      (screen.getByText("projects.filesNextPage") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByText("projects.filesPrevPage") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByText("projects.filesJump") as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      resolveSecond({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 3,
        text: "l3",
        lines: 1,
        eof: true,
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("l3")).toBeTruthy());
    expect(screen.queryByText("projects.filesLoading")).toBeNull();
    expect(
      (screen.getByText("projects.filesPrevPage") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("图片读取期间显示加载态", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "logo.png", kind: "file" }],
      truncated: false,
    });
    let resolveBytes!: (value: unknown) => void;
    readBytesMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBytes = resolve;
        }),
    );
    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("logo.png")).toBeTruthy());
    fireEvent.click(screen.getByText("logo.png"));
    await waitFor(() =>
      expect(screen.getByText("projects.filesLoading")).toBeTruthy(),
    );
    await act(async () => {
      resolveBytes({
        absolutePath: "/ws/logo.png",
        version: "v1",
        bytes: 8,
        offset: 0,
        eof: true,
        encoding: "base64",
        dataBase64: "iVBORw0KGgo=",
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByText("projects.filesLoading")).toBeNull());
    expect(screen.getByRole("img", { name: "logo.png" })).toBeTruthy();
  });

  it("路径版本截断时提示变更检测不完整，未截断不显示", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "README.md", kind: "file" }],
      truncated: false,
    });
    changesMock.mockResolvedValue({
      path: "",
      version: "v1",
      changed: false,
      truncated: true,
    });
    const { unmount } = render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    await waitFor(() =>
      expect(screen.getByText("projects.filesChangesTruncated")).toBeTruthy(),
    );
    unmount();

    changesMock.mockResolvedValue({
      path: "",
      version: "v1",
      changed: false,
      truncated: false,
    });
    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    expect(screen.queryByText("projects.filesChangesTruncated")).toBeNull();
  });

  it("刷新按钮重新读取当前预览文件", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "big.txt", kind: "file" }],
      truncated: false,
    });
    readMock
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "old",
        lines: 1,
        eof: true,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v2",
        bytes: 10,
        offset: 1,
        text: "new",
        lines: 1,
        eof: true,
      });
    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("big.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("big.txt"));
    await waitFor(() => expect(screen.getByText("old")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("projects.filesRefresh"));
    await waitFor(() => expect(screen.getByText("new")).toBeTruthy());
    expect(readMock).toHaveBeenLastCalledWith("s1", "big.txt", { offset: 1 });
  });

  it("changes 检测到变化时自动刷新当前预览", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [{ name: "big.txt", kind: "file" }],
      truncated: false,
    });
    readMock
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v1",
        bytes: 10,
        offset: 1,
        text: "old",
        lines: 1,
        eof: true,
      })
      .mockResolvedValueOnce({
        absolutePath: "/ws/big.txt",
        version: "v2",
        bytes: 10,
        offset: 1,
        text: "new",
        lines: 1,
        eof: true,
      });
    changesMock
      .mockResolvedValueOnce({
        path: "",
        version: "v1",
        changed: false,
        truncated: false,
      })
      .mockResolvedValueOnce({
        path: "",
        version: "v2",
        changed: true,
        truncated: false,
      });
    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("big.txt")).toBeTruthy());
    fireEvent.click(screen.getByText("big.txt"));
    await waitFor(() => expect(screen.getByText("old")).toBeTruthy());
    await waitFor(() => expect(changesMock).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(screen.getByText("new")).toBeTruthy());
  });

  it("目录中的符号链接显示链接标识且点击不触发读取/导航", async () => {
    listMock.mockResolvedValue({
      path: "",
      entries: [
        { name: "link", kind: "symlink" },
        { name: "README.md", kind: "file" },
      ],
      truncated: false,
    });
    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("link")).toBeTruthy());
    const symlinkRow = screen.getByTitle("projects.filesSymlink");
    expect(symlinkRow.textContent).toContain("🔗");
    fireEvent.click(screen.getByText("link"));
    await Promise.resolve();
    expect(readMock).not.toHaveBeenCalled();
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("刷新失败保留已有目录并展示错误，成功刷新后清除错误", async () => {
    listMock.mockResolvedValueOnce({
      path: "",
      entries: [{ name: "README.md", kind: "file" }],
      truncated: false,
    });
    listMock.mockRejectedValueOnce(new Error("refresh boom"));
    listMock.mockResolvedValueOnce({
      path: "",
      entries: [{ name: "NEW.md", kind: "file" }],
      truncated: false,
    });

    render(<ProjectWorkspaceFilesPanel sessionId="s1" />);
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("projects.filesRefresh"));
    await waitFor(() => expect(screen.getByText("refresh boom")).toBeTruthy());
    expect(screen.getByText("README.md")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("projects.filesRefresh"));
    await waitFor(() => expect(screen.getByText("NEW.md")).toBeTruthy());
    expect(screen.queryByText("refresh boom")).toBeNull();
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
