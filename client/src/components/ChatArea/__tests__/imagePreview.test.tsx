// MIT License
// Copyright (c) 2026 190615273@qq.com

import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const httpGetMock = vi.fn();
vi.mock("../../../services/httpClient", () => ({
  http: { get: (...args: unknown[]) => httpGetMock(...args) },
}));

import ImagePreview, { computeImageDisplaySize } from "../ImagePreview";

describe("computeImageDisplaySize（图片 Fit + 缩放）", () => {
  it("小图保持原始尺寸不放大，大图按容器等比缩小", () => {
    expect(computeImageDisplaySize(400, 200, 800, 600, 100)).toEqual({
      width: 400,
      height: 200,
    });
    expect(computeImageDisplaySize(1600, 800, 800, 600, 100)).toEqual({
      width: 768,
      height: 384,
    });
  });

  it("缩放按 Fit 基准乘以百分比，异常缩放回退 100", () => {
    expect(computeImageDisplaySize(1600, 800, 800, 600, 150)).toEqual({
      width: 1152,
      height: 576,
    });
    expect(computeImageDisplaySize(400, 200, 800, 600, 50)).toEqual({
      width: 200,
      height: 100,
    });
    expect(computeImageDisplaySize(400, 200, 800, 600, 0)).toEqual({
      width: 400,
      height: 200,
    });
  });
});

describe("ImagePreview 组件", () => {
  afterEach(() => {
    cleanup();
    httpGetMock.mockReset();
  });

  it("按缩放值设置展示尺寸，加载失败显示错误态", () => {
    render(
      <ImagePreview
        file={{
          path: "/docs/a.png",
          name: "a.png",
          content: "data:image/png;base64,AAAA",
          type: "image",
        }}
        contentZoom={150}
      />,
    );
    const img = screen.getByAltText("a.png") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 200, configurable: true });
    fireEvent.load(img);
    expect(img.style.width).toBe("600px");
    expect(img.style.height).toBe("300px");

    fireEvent.error(img);
    expect(screen.getByText("图片加载失败")).toBeInTheDocument();
    expect(screen.queryByAltText("a.png")).toBeNull();
  });

  it("Ctrl/Cmd + 滚轮触发缩放回调，普通滚轮不拦截", () => {
    const onZoomChange = vi.fn();
    render(
      <ImagePreview
        file={{
          path: "/docs/a.png",
          name: "a.png",
          content: "data:image/png;base64,AAAA",
          type: "image",
        }}
        contentZoom={100}
        onZoomChange={onZoomChange}
      />,
    );
    const container = screen.getByTestId("image-preview");

    const plain = new WheelEvent("wheel", {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(plain);
    expect(onZoomChange).not.toHaveBeenCalled();
    expect(plain.defaultPrevented).toBe(false);

    const zoomIn = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(zoomIn);
    expect(onZoomChange).toHaveBeenCalledWith(110);
    expect(zoomIn.defaultPrevented).toBe(true);

    container.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: 100,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onZoomChange).toHaveBeenLastCalledWith(90);
  });

  it("Ctrl/Cmd + 滚轮缩放后保持指针处的图片内容原位", () => {
    const file = {
      path: "/docs/a.png",
      name: "a.png",
      content: "data:image/png;base64,AAAA",
      type: "image" as const,
    };
    function Harness() {
      const [zoom, setZoom] = useState(100);
      return (
        <ImagePreview file={file} contentZoom={zoom} onZoomChange={setZoom} />
      );
    }
    render(<Harness />);
    const container = screen.getByTestId("image-preview");
    const img = screen.getByAltText("a.png") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 200, configurable: true });
    fireEvent.load(img);

    Object.defineProperty(container, "clientWidth", { value: 400, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 300, configurable: true });
    Object.defineProperty(container, "scrollWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "scrollHeight", { value: 600, configurable: true });
    container.scrollLeft = 100;
    container.scrollTop = 50;

    act(() => {
      container.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -100,
          ctrlKey: true,
          clientX: 50,
          clientY: 20,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(container.scrollLeft).toBe(115);
    expect(container.scrollTop).toBe(57);
  });

  it("本地图片经 http 鉴权读取为 blob URL 展示，卸载时释放", async () => {
    httpGetMock.mockResolvedValue({ ok: true, data: new Blob(["png"]) });
    const createObjectURL = vi.fn(() => "blob:local-image");
    const revokeObjectURL = vi.fn();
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

    const { unmount } = render(
      <ImagePreview
        file={{
          path: "E:\\output\\a.png",
          name: "a.png",
          content: "http://127.0.0.1:18990/api/file/html/E%3A/output/a.png",
          type: "image",
        }}
      />,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    const img = (await screen.findByAltText("a.png")) as HTMLImageElement;
    expect(httpGetMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent("E:\\output\\a.png")}`,
      { responseType: "blob" },
    );
    expect(img.getAttribute("src")).toBe("blob:local-image");

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:local-image");
  });

  it("本地图片读取失败显示加载失败态", async () => {
    httpGetMock.mockRejectedValueOnce(new Error("401"));
    render(
      <ImagePreview
        file={{
          path: "E:\\output\\missing.png",
          name: "missing.png",
          content: "http://127.0.0.1:18990/api/file/html/E%3A/output/missing.png",
          type: "image",
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("图片加载失败")).toBeInTheDocument();
    });
  });
});
