// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { computeWheelZoom } from "../previewZoomWheel";

describe("computeWheelZoom（Ctrl/Cmd + 滚轮缩放步进）", () => {
  it("向上滚放大 10%、向下滚缩小 10%", () => {
    expect(computeWheelZoom(100, -100)).toBe(110);
    expect(computeWheelZoom(100, 100)).toBe(90);
  });

  it("限制在 25%–400% 范围内", () => {
    expect(computeWheelZoom(400, -100)).toBe(400);
    expect(computeWheelZoom(25, 100)).toBe(25);
    expect(computeWheelZoom(395, -100)).toBe(400);
    expect(computeWheelZoom(30, 100)).toBe(25);
  });

  it("异常缩放回退 100、deltaY 为 0 保持当前值", () => {
    expect(computeWheelZoom(0, -100)).toBe(110);
    expect(computeWheelZoom(Number.NaN, 100)).toBe(90);
    expect(computeWheelZoom(150, 0)).toBe(150);
  });
});
