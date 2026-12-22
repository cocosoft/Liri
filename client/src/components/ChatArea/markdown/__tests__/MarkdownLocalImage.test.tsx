// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const getMock = vi.fn();

vi.mock("../../../../services/httpClient", () => ({
  http: { get: (...args: unknown[]) => getMock(...args) },
}));

import MarkdownLocalImage from "../MarkdownLocalImage";

const createObjectURL = vi.fn(() => "blob:mock-image");
const revokeObjectURL = vi.fn();

describe("MarkdownLocalImage（本地图片带鉴权读取）", () => {
  beforeEach(() => {
    getMock.mockReset();
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("本地图片经 http 鉴权读取为 blob URL 展示，卸载时释放", async () => {
    getMock.mockResolvedValue({ ok: true, data: new Blob(["png"]) });
    const { unmount } = render(
      <MarkdownLocalImage
        resolvedSrc="http://127.0.0.1/api/file/html/E%3A/out/a.png"
        localPath="E:/out/a.png"
        alt="示例图"
      />,
    );
    expect(screen.getByRole("status")).toBeInTheDocument();
    const img = (await screen.findByAltText("示例图")) as HTMLImageElement;
    expect(getMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent("E:/out/a.png")}`,
      { responseType: "blob" },
    );
    expect(img.src).toBe("blob:mock-image");

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-image");
  });

  it("本地图片读取失败时降级显示 alt 文本", async () => {
    getMock.mockRejectedValueOnce(new Error("network down"));
    render(
      <MarkdownLocalImage
        resolvedSrc="http://127.0.0.1/api/file/html/E%3A/out/a.png"
        localPath="E:/out/a.png"
        alt="示例图"
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("示例图")).toBeInTheDocument();
    });
    expect(screen.queryByAltText("示例图")).toBeNull();
  });

  it("远程图片加载失败时降级显示 alt 文本", () => {
    render(
      <MarkdownLocalImage
        resolvedSrc="https://cdn.test/missing.png"
        localPath={null}
        alt="缺失图"
      />,
    );
    const img = screen.getByAltText("缺失图");
    fireEvent.error(img);
    expect(screen.getByText("缺失图")).toBeInTheDocument();
    expect(screen.queryByAltText("缺失图")).toBeNull();
  });

  it("远程图片直接按 URL 渲染，不调用鉴权接口", () => {
    render(
      <MarkdownLocalImage
        resolvedSrc="https://cdn.test/a.png"
        localPath={null}
        alt="远程图"
      />,
    );
    const img = screen.getByAltText("远程图") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://cdn.test/a.png");
    expect(getMock).not.toHaveBeenCalled();
  });
});
