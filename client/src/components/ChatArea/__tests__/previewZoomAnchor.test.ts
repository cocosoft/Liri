// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { computeAnchoredScroll } from "../previewZoomAnchor";

describe("computeAnchoredScroll（缩放锚点滚动）", () => {
  it("放大/缩小时保持锚点处内容停留在原视口位置", () => {
    expect(
      computeAnchoredScroll(
        { x: 50, y: 20, scrollLeft: 100, scrollTop: 50, zoom: 100 },
        200,
        { left: 1000, top: 1000 },
      ),
    ).toEqual({ scrollLeft: 250, scrollTop: 120 });

    expect(
      computeAnchoredScroll(
        { x: 50, y: 20, scrollLeft: 100, scrollTop: 50, zoom: 100 },
        50,
        { left: 1000, top: 1000 },
      ),
    ).toEqual({ scrollLeft: 25, scrollTop: 15 });
  });

  it("结果夹取到可滚动范围（不回退到负数）", () => {
    expect(
      computeAnchoredScroll(
        { x: 10, y: 10, scrollLeft: 5, scrollTop: 5, zoom: 200 },
        100,
        { left: 100, top: 100 },
      ),
    ).toEqual({ scrollLeft: 0, scrollTop: 0 });

    expect(
      computeAnchoredScroll(
        { x: 50, y: 20, scrollLeft: 100, scrollTop: 50, zoom: 100 },
        400,
        { left: 120, top: 80 },
      ),
    ).toEqual({ scrollLeft: 120, scrollTop: 80 });
  });

  it("非法缩放值按原缩放处理（滚动位置不变）", () => {
    expect(
      computeAnchoredScroll(
        { x: 50, y: 20, scrollLeft: 100, scrollTop: 50, zoom: 0 },
        Number.NaN,
        { left: 1000, top: 1000 },
      ),
    ).toEqual({ scrollLeft: 100, scrollTop: 50 });
  });
});
