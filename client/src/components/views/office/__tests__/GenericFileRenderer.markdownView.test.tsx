// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GenericFileRenderer — Markdown 预览/源码视图切换回归（对齐 dsh 多查看器）。
 */
import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const buildFilePreviewMock = vi.fn();
vi.mock("../../../../stores/chat", () => ({
  buildFilePreview: (...args: unknown[]) => buildFilePreviewMock(...args),
  inferFileType: () => "markdown",
}));

vi.mock("../../../ChatArea/MarkdownRenderer", () => ({
  default: ({ content }: { content: string }) => (
    <div data-testid="md-rendered">{content}</div>
  ),
}));

import { afterEach } from "vitest";
import { GenericFileRenderer } from "../renderers/GenericFileRenderer";
import type { FileInfo } from "../../../../stores/officeStore";

const FILE: FileInfo = {
  id: "1",
  name: "doc.md",
  size: 20,
  mtime: 0,
  path: "E:\\output\\doc.md",
};

describe("GenericFileRenderer Markdown 视图切换", () => {
  afterEach(() => {
    cleanup();
    buildFilePreviewMock.mockReset();
  });

  it("可在渲染预览与源码视图之间切换，源码视图展示原始 Markdown", async () => {
    buildFilePreviewMock.mockResolvedValue({
      path: FILE.path,
      name: FILE.name,
      content: "# Hello\n\n**bold**",
      type: "markdown",
      language: "markdown",
    });

    const { container } = render(<GenericFileRenderer file={FILE} />);

    expect(await screen.findByTestId("md-rendered")).toHaveTextContent(
      "# Hello",
    );
    expect(screen.getByTestId("md-view-preview")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("md-view-source"));

    expect(screen.queryByTestId("md-rendered")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("# Hello");
    expect(container.querySelector("pre")?.textContent).toContain("**bold**");
    expect(screen.getByTestId("md-view-source")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("md-view-preview"));
    expect(screen.getByTestId("md-rendered")).toBeInTheDocument();
    expect(buildFilePreviewMock).toHaveBeenCalledWith(FILE.path);
  });
});
