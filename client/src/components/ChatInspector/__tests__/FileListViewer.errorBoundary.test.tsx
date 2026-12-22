// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FileListViewer 预览错误边界回归：
 * 渲染器抛异常时只降级为预览错误态与重试按钮，不让整个文件面板白屏。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("../../ChatArea/FilePreviewContent", () => ({
  default: () => {
    throw new Error("renderer boom");
  },
}));

import FileListViewer from "../FileListViewer";
import { useChatStore } from "../../../stores/chat";

describe("FileListViewer 预览错误边界", () => {
  afterEach(() => {
    cleanup();
    useChatStore.setState({ previewFile: null });
    vi.restoreAllMocks();
  });

  it("预览渲染异常时降级为错误态与重试按钮", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useChatStore.setState({
      previewFile: {
        path: "E:\\output\\broken.pdf",
        name: "broken.pdf",
        content: "",
        type: "pdf",
      },
    });

    render(<FileListViewer />);

    expect(screen.getByText("预览渲染失败")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
