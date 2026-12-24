import { describe, expect, it } from "vitest";
import { fitPptxSvgTextOverflow } from "../pptxSvgTextFit";
import {
  encodePptxTextWarpAdj,
  PPTX_JUSTIFY_MARKER,
  PPTX_TEXT_WARP_MARKERS,
} from "../pptxPreviewNormalize";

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

  it("为文本字体栈补齐 CJK 回退字体（插入在 sans-serif 之前）", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="200" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<span style="font-family: &quot;Calibri&quot;, sans-serif">中文标题</span></div></foreignObject></svg>';
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toContain("Microsoft YaHei");
    expect(out.indexOf("Microsoft YaHei")).toBeLessThan(
      out.lastIndexOf("sans-serif"),
    );
  });

  it("项目符号 span 补齐同段首个 run 的字号与颜色", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="400" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="display:flex;justify-content:flex-start">' +
      '<span style="flex-shrink:0;display:inline-block;width:30px;margin-left:-30px;font-family:&quot;Segoe UI Symbol&quot;">➢</span>' +
      '<span style="flex:1;min-width:0"><span style="font-family:微软雅黑;font-size:26.6667px;color:rgb(2, 103, 194);font-weight:bold">管理从经验型向现代型转变</span></span>' +
      "</p></div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toMatch(
      /display:\s*inline-block[^"]*font-size:\s*26\.6667px[^"]*color:\s*rgb\(2,\s*103,\s*194\)/,
    );
  });

  it("图片改按形状外框拉伸（preserveAspectRatio none），避免比例不符时内缩", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<image href="data:image/png;base64,AAAA" width="545" height="57" preserveAspectRatio="xMidYMid meet"/>' +
      '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"></div></foreignObject></svg>';
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toContain('preserveAspectRatio="none"');
    expect(out).not.toContain("xMidYMid meet");
  });

  it("Calibri 字体栈优先回退到等线（Office 默认主题的中西文配对）", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="200" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<span style="font-family: Calibri, sans-serif">中文标题</span></div></foreignObject></svg>';
    const out = fitPptxSvgTextOverflow(svg);
    expect(out.indexOf("DengXian")).toBeGreaterThan(-1);
    expect(out.indexOf("DengXian")).toBeLessThan(
      out.indexOf("Microsoft YaHei"),
    );
  });

  it("表格单元格段落补 PowerPoint 单倍行距 line-height: 1.2", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="300" height="80"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;overflow:hidden">' +
      '<table style="width:100%;height:100%"><tbody><tr style="height:39px">' +
      '<td><p style="margin:0">单元格文本</p></td></tr></tbody></table></div></foreignObject></svg>';
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toMatch(/<p style="margin:\s*0px?;?\s*line-height:\s*1\.2/);
  });

  it("未设置行距的段补 PowerPoint 单倍行距 line-height: 1.2", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="300" height="80"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="display:flex;justify-content:flex-start"><span style="flex:1;min-width:0">默认行距文本</span></p>' +
      '<p style="display:flex;line-height:1.8"><span style="flex:1;min-width:0">显式行距文本</span></p>' +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toMatch(/display:\s*flex;\s*justify-content:\s*flex-start;\s*line-height:\s*1\.2/);
    expect(out).toMatch(/line-height:\s*1\.8/);
  });

  it("首尾空格占位符还原为普通空格", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="300" height="40"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p><span>2.\uE000</span><span>预期成效</span></p>' +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toContain("2. ");
    expect(out).not.toContain("\uE000");
  });

  it("居中/右对齐段落折算为内容 span 的 text-align", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="300" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="display:flex;justify-content:center"><span style="flex:1;min-width:0">居中标题</span></p>' +
      '<p style="display:flex;justify-content:flex-end"><span style="flex:1;min-width:0">右对齐说明</span></p>' +
      '<p style="display:flex;justify-content:flex-start"><span style="flex:1;min-width:0">左对齐正文</span></p>' +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toMatch(/text-align:\s*center/);
    expect(out).toMatch(/text-align:\s*right/);
    expect(out).not.toMatch(/text-align:\s*left/);
  });

  it("两端对齐标记还原为 text-align: justify 并从文本中剥离", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="300" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      `<p style="display:flex;justify-content:flex-start"><span style="flex:1;min-width:0">${PPTX_JUSTIFY_MARKER}Justified body text</span></p>` +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).toMatch(/text-align:\s*justify/);
    expect(out).not.toContain(PPTX_JUSTIFY_MARKER);
    expect(out).toContain("Justified body text");
  });

  it("横向溢出时按宽度比例缩小字号与行距", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="line-height: 1.5"><span style="font-size: 20px">横向溢出长文本</span></p></div></foreignObject></svg>';
    const descriptors = {
      clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
      scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
      clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
      scrollWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth"),
    };
    const isTarget = (el: HTMLElement) =>
      el.localName === "div" && (el.textContent ?? "").includes("横向溢出");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 50 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 50 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 100 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        if (!isTarget(this)) return 0;
        const span = this.querySelector("span");
        const size = parseFloat(span?.style.fontSize ?? "20") || 20;
        return Math.round((200 * size) / 20);
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toMatch(/font-size:\s*10px/);
      expect(out).toMatch(/line-height:\s*0\.75/);
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        if (descriptor) {
          Object.defineProperty(HTMLElement.prototype, name, descriptor);
        } else {
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
            name
          ];
        }
      }
    }
  });

  it("窄框中过大的段落缩进被清零，避免行宽塌缩导致文字被裁", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="55" height="261"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;padding:4.8px 15px">' +
      '<p style="margin: 0px 0px 0px 36px"><span>问题分类</span></p></div></foreignObject></svg>';
    const descriptors = {
      clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
      scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
      clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
      scrollWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth"),
    };
    const isTarget = (el: HTMLElement) =>
      el.localName === "div" && (el.textContent ?? "").includes("问题分类");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 261 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 261 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 55 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 55 : 0;
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toMatch(/margin:\s*0px/);
      expect(out).not.toContain("36px");
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        if (descriptor) {
          Object.defineProperty(HTMLElement.prototype, name, descriptor);
        } else {
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
            name
          ];
        }
      }
    }
  });

  it("弧形文字标记转为逐字弧形排布并移除零宽标记", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="200" height="200"><div xmlns="http://www.w3.org/1999/xhtml">' +
      `<span style="font-size: 20px; color: rgb(255, 255, 255)">${PPTX_TEXT_WARP_MARKERS.archUp}个人操作视图</span>` +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).not.toContain(PPTX_TEXT_WARP_MARKERS.archUp);
    expect(out).toContain("rotate(");
    expect((out.match(/rotate\(/g) ?? []).length).toBe(6);
    expect(out).toContain("position: absolute");
  });

  it("弧形文字按椭圆弧排布并消费零宽 adj 位串", () => {
    const marker =
      PPTX_TEXT_WARP_MARKERS.archDown + encodePptxTextWarpAdj(941061);
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="200" height="100"><div xmlns="http://www.w3.org/1999/xhtml">' +
      '<p style="justify-content: center"><span style="font-size: 20px">' +
      `${marker}个人操作视图</span></p>` +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).not.toContain(PPTX_TEXT_WARP_MARKERS.archDown);
    expect(out).not.toContain(encodePptxTextWarpAdj(941061));
    expect(out).toContain('overflow="visible"');
    expect((out.match(/rotate\(/g) ?? []).length).toBe(6);
    expect((out.match(/font-size: 20px/g) ?? []).length).toBe(6);
  });

  it("波浪文字标记转为逐字正弦波排布并移除零宽标记", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="220" height="120"><div xmlns="http://www.w3.org/1999/xhtml">' +
      `<span style="font-size: 20px">${PPTX_TEXT_WARP_MARKERS.wave2}波浪文字</span>` +
      "</div></foreignObject></svg>";
    const out = fitPptxSvgTextOverflow(svg);
    expect(out).not.toContain(PPTX_TEXT_WARP_MARKERS.wave2);
    expect(out).toContain("rotate(");
    expect((out.match(/rotate\(/g) ?? []).length).toBe(4);
    expect(out).toContain("position: absolute");
  });

  it("溢出不足半行时直接扩高而不缩字（避免折行位置改变）", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="line-height: 40px"><span style="font-size: 20px">轻微溢出文本</span></p></div></foreignObject></svg>';
    const names = ["clientHeight", "scrollHeight", "clientWidth", "scrollWidth"] as const;
    const saved = Object.fromEntries(
      names.map((n) => [n, Object.getOwnPropertyDescriptor(HTMLElement.prototype, n)]),
    );
    const isTarget = (el: HTMLElement) =>
      el.localName === "div" && (el.textContent ?? "").includes("轻微溢出文本");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 50 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 55 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 100 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 100 : 0;
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toContain("font-size: 20px");
      expect(out).toMatch(/height="55"/);
    } finally {
      for (const name of names) {
        const descriptor = saved[name];
        if (descriptor) {
          Object.defineProperty(HTMLElement.prototype, name, descriptor);
        } else {
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
        }
      }
    }
  });

  it("像素取整造成的 ≤1.5px 溢出视为未溢出（不缩字也不扩高）", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="line-height: 40px"><span style="font-size: 20px">取整溢出文本</span></p></div></foreignObject></svg>';
    const names = ["clientHeight", "scrollHeight", "clientWidth", "scrollWidth"] as const;
    const saved = Object.fromEntries(
      names.map((n) => [n, Object.getOwnPropertyDescriptor(HTMLElement.prototype, n)]),
    );
    const isTarget = (el: HTMLElement) =>
      el.localName === "div" && (el.textContent ?? "").includes("取整溢出文本");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 50 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return isTarget(this) ? 51 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 100 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        return isTarget(this) ? 100 : 0;
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toContain("font-size: 20px");
      expect(out).toMatch(/height="50"/);
    } finally {
      for (const name of names) {
        const descriptor = saved[name];
        if (descriptor) {
          Object.defineProperty(HTMLElement.prototype, name, descriptor);
        } else {
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
        }
      }
    }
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

  it("wrap=none 标记禁用折行并按居中回移", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="120" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="margin: 0px; display: flex; justify-content: center; line-height: 1.2">' +
      '<span style="flex: 1 1 0%; min-width: 0px;">' +
      '<span style="font-size: 20px">\u2063综合管理体系</span></span></p>' +
      "</div></foreignObject></svg>";
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    const originalRangeRect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return this.localName === "span" &&
          (this.textContent ?? "").includes("综合管理体系") &&
          this.style.flex
          ? 100
          : 0;
      },
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value() {
        return {
          width: 110,
          height: 20,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON() {},
        };
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).not.toContain("\u2063");
      expect(out).toContain("white-space: nowrap");
      expect(out).toContain("left: -5px");
    } finally {
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      }
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRangeRect);
      } else {
        delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
      }
    }
  });

  it("段末闭合标点可悬挂时保持单行并按居中回移", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<foreignObject width="120" height="50"><div xmlns="http://www.w3.org/1999/xhtml" ' +
      'style="width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden">' +
      '<p style="margin: 0px; display: flex; line-height: 1.2">' +
      '<span style="flex: 1 1 0%; min-width: 0px; text-align: center;">' +
      '<span style="font-size: 20px">标题“好”</span></span></p>' +
      "</div></foreignObject></svg>";
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    const originalRangeRect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      "getBoundingClientRect",
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return this.localName === "span" && (this.textContent ?? "").includes("标题“好”") && this.style.flex
          ? 100
          : 0;
      },
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value() {
        const length = this.toString().length;
        return {
          width: length >= 5 ? 110 : 90,
          height: 20,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON() {},
        };
      },
    });
    try {
      const out = fitPptxSvgTextOverflow(svg);
      expect(out).toContain("white-space: nowrap");
      expect(out).toContain("left: -5px");
    } finally {
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      }
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRangeRect);
      } else {
        delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
      }
    }
  });
});
