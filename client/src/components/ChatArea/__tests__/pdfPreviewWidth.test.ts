import { describe, expect, it } from "vitest";
import {
  classifyPdfLoadError,
  computePdfPageWidth,
  computePdfRasterScale,
  PDF_MAX_RASTER_PIXELS,
  parsePdfPageInput,
  pickCurrentPdfPage,
} from "../PdfPreview";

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

describe("computePdfRasterScale（PDF 栅格倍率与位图上限）", () => {
  it("普通页面按 cssScale × DPR 栅格化，DPR 上限为 2", () => {
    expect(computePdfRasterScale(600, 800, 1, 2)).toBe(2);
    expect(computePdfRasterScale(600, 800, 1, 3)).toBe(2);
    expect(computePdfRasterScale(600, 800, 2, 1)).toBe(2);
  });

  it("超高缩放或超大页面时按 16M 像素上限收敛", () => {
    const scale = computePdfRasterScale(600, 800, 4, 2);
    expect(scale).toBeLessThan(8);
    expect(600 * scale * 800 * scale).toBeLessThanOrEqual(
      PDF_MAX_RASTER_PIXELS + 1e-3,
    );
  });

  it("非法参数安全回退（cssScale 回退 1、DPR 至少 1）", () => {
    expect(computePdfRasterScale(600, 800, Number.NaN, 0)).toBe(1);
  });
});

describe("pickCurrentPdfPage（滚动位置 → 当前页）", () => {
  const pages = [
    { page: 1, top: 0, bottom: 300 },
    { page: 2, top: 312, bottom: 612 },
    { page: 3, top: 624, bottom: 924 },
  ];

  it("视口中心落在某页内时返回该页", () => {
    expect(pickCurrentPdfPage(pages, 50)).toBe(1);
    expect(pickCurrentPdfPage(pages, 400)).toBe(2);
    expect(pickCurrentPdfPage(pages, 900)).toBe(3);
  });

  it("视口中心落在页间距时取中心最近的页", () => {
    // 两页中心为 150 / 462，等距中点 306（并列保留前者）；305 偏第 1 页、307 偏第 2 页
    expect(pickCurrentPdfPage(pages, 305)).toBe(1);
    expect(pickCurrentPdfPage(pages, 306)).toBe(1);
    expect(pickCurrentPdfPage(pages, 307)).toBe(2);
    expect(pickCurrentPdfPage(pages, 310)).toBe(2);
  });

  it("视口在文档上方/下方时钳制到首尾页，空列表回退第 1 页", () => {
    expect(pickCurrentPdfPage(pages, -100)).toBe(1);
    expect(pickCurrentPdfPage(pages, 9999)).toBe(3);
    expect(pickCurrentPdfPage([], 500)).toBe(1);
  });
});

describe("parsePdfPageInput（页码输入解析）", () => {
  it("接受正整数并在越界时夹取到总页数，非法输入返回 null", () => {
    expect(parsePdfPageInput("3", 5)).toBe(3);
    expect(parsePdfPageInput(" 12 ", 5)).toBe(5);
    expect(parsePdfPageInput("2", 1)).toBe(1);
    expect(parsePdfPageInput("0", 5)).toBeNull();
    expect(parsePdfPageInput("-2", 5)).toBeNull();
    expect(parsePdfPageInput("abc", 5)).toBeNull();
    expect(parsePdfPageInput("", 5)).toBeNull();
  });
});

describe("classifyPdfLoadError（加载失败归类）", () => {
  it("识别加密与非法格式异常，其余归为 other", () => {
    const passwordErr = new Error("no password");
    passwordErr.name = "PasswordException";
    const invalidErr = new Error("invalid pdf");
    invalidErr.name = "InvalidPDFException";

    expect(classifyPdfLoadError(passwordErr)).toBe("password");
    expect(classifyPdfLoadError(invalidErr)).toBe("invalid");
    expect(classifyPdfLoadError(new Error("boom"))).toBe("other");
    expect(classifyPdfLoadError("plain string")).toBe("other");
    expect(classifyPdfLoadError(null)).toBe("other");
  });
});
