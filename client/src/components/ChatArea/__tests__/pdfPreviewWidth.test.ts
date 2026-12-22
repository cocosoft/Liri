import { describe, expect, it } from "vitest";
import { computePdfPageWidth } from "../PdfPreview";

describe("computePdfPageWidth（PDF Fit width + 缩放基准）", () => {
  it("100% 时按容器宽度减去左右内边距作为页面宽度", () => {
    expect(computePdfPageWidth(1000, 100)).toBe(976);
    expect(computePdfPageWidth(640, 100)).toBe(616);
  });

  it("缩放按百分比放大/缩小并取整，异常缩放回退 100", () => {
    expect(computePdfPageWidth(1000, 150)).toBe(1464);
    expect(computePdfPageWidth(1000, 25)).toBe(244);
    expect(computePdfPageWidth(1000, 0)).toBe(976);
    expect(computePdfPageWidth(1000, Number.NaN)).toBe(976);
  });

  it("窄容器保持基础宽度下限，极端缩放仍保留最小可渲染宽度", () => {
    // 容器宽度 200 < 320 下限 ⇒ base = max(240, 320-24) = 296
    expect(computePdfPageWidth(200, 100)).toBe(296);
    expect(computePdfPageWidth(200, 10)).toBe(60);
  });
});
