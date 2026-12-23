import { describe, expect, it } from "vitest";
import { fitPptxSvgTextOverflow } from "../pptxSvgTextFit";

describe("fitPptxSvgTextOverflow", () => {
  it("无 foreignObject 时原样返回", () => {
    const svg = '<svg viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>';
    expect(fitPptxSvgTextOverflow(svg)).toBe(svg);
  });

  it("移除空数据源的 image 元素，保留正常图片", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<g><image href="data:image/jpeg;base64," width="10" height="10"/></g>' +
      '<image href="data:image/png;base64,AAAA" width="5" height="5"/></svg>';
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).not.toMatch(/data:image\/jpeg;base64,\s*"/);
    expect(out).toContain("data:image/png;base64,AAAA");
  });

  it("按内容高度扩展居中文本框并平移 y 保持视觉位置", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;justify-content:center">' +
      "溢出文本</div></foreignObject></svg>";
    const originalClient = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    const originalScroll = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.localName === "div" &&
          (this.textContent ?? "").includes("溢出文本")
          ? 50
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.style.justifyContent === "flex-start" ? 70 : 60;
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toMatch(/height="70"/);
      expect(out).toMatch(/y="-10"/);
    } finally {
      if (originalClient) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          originalClient,
        );
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)
          .clientHeight;
      }
      if (originalScroll) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollHeight",
          originalScroll,
        );
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)
          .scrollHeight;
      }
    }
  });
});
