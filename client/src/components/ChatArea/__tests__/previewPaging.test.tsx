/**
 * 大文本预览分页加载：点击「加载更多」按 nextOffset 请求后续分块并追加，
 * 加载失败保留按钮提示重试，未截断文件不显示加载条。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { FilePreview } from "../../../types";

const getMock = vi.fn();

vi.mock("@/services/httpClient", () => ({
  httpLegacy: { get: (...args: unknown[]) => getMock(...args) },
  http: { get: (...args: unknown[]) => getMock(...args) },
  unwrapOrThrow: (res: unknown) => res,
}));

import FilePreviewContent from "../FilePreviewContent";

function makeFile(overrides: Partial<FilePreview> = {}): FilePreview {
  return {
    path: "E:\\output\\big.txt",
    name: "big.txt",
    content: "第一段",
    type: "text",
    size: 10,
    truncated: true,
    nextOffset: 9,
    ...overrides,
  };
}

describe("FilePreviewContent — 大文本分页加载", () => {
  beforeEach(() => getMock.mockReset());
  afterEach(() => cleanup());

  it("点击加载更多后追加下一分块，全部加载后隐藏按钮", async () => {
    getMock.mockResolvedValueOnce({
      content: "第二段",
      truncated: false,
      nextOffset: null,
    });
    const { container } = render(
      <FilePreviewContent file={makeFile()} onClose={() => {}} />,
    );

    const button = screen.getByTestId("preview-load-more");
    expect(button).toHaveTextContent("加载更多");
    fireEvent.click(button);

    await waitFor(() =>
      expect(container.textContent).toContain("第一段第二段"),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("preview-load-more")).toBeNull(),
    );
    expect(getMock).toHaveBeenCalledWith("/api/file/read", {
      params: { path: "E:\\output\\big.txt", offset: 9 },
    });
  });

  it("滚动到接近底部时自动加载下一页，未到底部不触发", async () => {
    getMock.mockResolvedValueOnce({
      content: "第二段",
      truncated: false,
      nextOffset: null,
    });
    render(<FilePreviewContent file={makeFile()} onClose={() => {}} />);
    const scroller = screen.getByTestId("preview-scroll");
    Object.defineProperty(scroller, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 300,
      configurable: true,
    });

    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    expect(getMock).not.toHaveBeenCalled();

    scroller.scrollTop = 700;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith("/api/file/read", {
        params: { path: "E:\\output\\big.txt", offset: 9 },
      }),
    );
  });

  it("加载失败后滚动不再自动重试（仅手动点击按钮）", async () => {
    getMock.mockRejectedValueOnce(new Error("network down"));
    render(<FilePreviewContent file={makeFile()} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId("preview-load-more"));
    await waitFor(() =>
      expect(screen.getByTestId("preview-load-more-hint")).toHaveTextContent(
        "加载更多失败，请重试",
      ),
    );

    const scroller = screen.getByTestId("preview-scroll");
    Object.defineProperty(scroller, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 300,
      configurable: true,
    });
    scroller.scrollTop = 700;
    fireEvent.scroll(scroller);
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it("加载失败时保留按钮并提示重试", async () => {
    getMock.mockRejectedValueOnce(new Error("network down"));
    render(<FilePreviewContent file={makeFile()} onClose={() => {}} />);

    fireEvent.click(screen.getByTestId("preview-load-more"));

    await waitFor(() =>
      expect(screen.getByTestId("preview-load-more-hint")).toHaveTextContent(
        "加载更多失败，请重试",
      ),
    );
    expect(screen.getByTestId("preview-load-more")).not.toBeDisabled();
  });

  it("未截断文件不显示加载更多", () => {
    render(
      <FilePreviewContent
        file={makeFile({ truncated: false, nextOffset: undefined })}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId("preview-load-more")).toBeNull();
  });

  it("CSV 表格视图支持分页加载更多并追加内容", async () => {
    getMock.mockResolvedValueOnce({
      content: "3,4",
      truncated: false,
      nextOffset: null,
    });
    render(
      <FilePreviewContent
        file={makeFile({
          path: "E:\\output\\big.csv",
          name: "big.csv",
          content: "a,b\n1,2\n",
        })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("table")).toBeInTheDocument();
    const button = screen.getByTestId("preview-load-more");
    expect(button).toBeInTheDocument();

    const scroller = screen.getByTestId("preview-scroll");
    Object.defineProperty(scroller, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 300,
      configurable: true,
    });
    scroller.scrollTop = 700;
    fireEvent.scroll(scroller);

    await waitFor(() =>
      expect(getMock).toHaveBeenCalledWith("/api/file/read", {
        params: { path: "E:\\output\\big.csv", offset: 9 },
      }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("preview-load-more")).toBeNull();
      expect(screen.getByRole("table")).toHaveTextContent("3");
    });
  });
});
