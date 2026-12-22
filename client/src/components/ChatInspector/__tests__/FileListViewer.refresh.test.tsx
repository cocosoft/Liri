// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FileListViewer 预览刷新回归：
 * 头部刷新按钮重新读取当前文件并重挂渲染器，失败展示提示。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const buildFilePreviewMock = vi.fn();
vi.mock("../../../stores/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../stores/chat")>();
  return {
    ...actual,
    buildFilePreview: (...args: unknown[]) => buildFilePreviewMock(...args),
  };
});

vi.mock("../../ChatArea/FilePreviewContent", () => ({
  default: ({ file }: { file: { content: string } }) => (
    <div data-testid="preview-content">{file.content}</div>
  ),
}));

import FileListViewer from "../FileListViewer";
import { useChatStore } from "../../../stores/chat";

describe("FileListViewer 预览刷新", () => {
  afterEach(() => {
    cleanup();
    buildFilePreviewMock.mockReset();
    useChatStore.setState({ previewFile: null });
  });

  it("点击刷新重新读取文件内容并更新预览", async () => {
    const path = "E:\\output\\note.txt";
    useChatStore.setState({
      previewFile: { path, name: "note.txt", content: "old", type: "text" },
    });
    buildFilePreviewMock.mockResolvedValue({
      path,
      name: "note.txt",
      content: "fresh",
      type: "text",
    });

    render(<FileListViewer />);
    expect(screen.getByTestId("preview-content")).toHaveTextContent("old");

    fireEvent.click(screen.getByTestId("file-preview-refresh"));

    await waitFor(() => {
      expect(screen.getByTestId("preview-content")).toHaveTextContent("fresh");
    });
    expect(buildFilePreviewMock).toHaveBeenCalledWith(path);
  });

  it("刷新失败展示提示", async () => {
    useChatStore.setState({
      previewFile: {
        path: "E:\\output\\missing.txt",
        name: "missing.txt",
        content: "old",
        type: "text",
      },
    });
    buildFilePreviewMock.mockRejectedValueOnce(new Error("boom"));

    render(<FileListViewer />);
    fireEvent.click(screen.getByTestId("file-preview-refresh"));

    expect(
      await screen.findByTestId("file-preview-refresh-failed"),
    ).toHaveTextContent("刷新预览失败");
  });
});
