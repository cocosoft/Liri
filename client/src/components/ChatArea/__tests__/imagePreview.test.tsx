// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  afterEach(() => cleanup());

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
});
