import { describe, expect, it, vi } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  inlinePptxBlobImages,
  normalizePptxForPreview,
} from "../pptxPreviewNormalize";

function buildPptx(files: Record<string, string>): ArrayBuffer {
  const zipped = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  );
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("normalizePptxForPreview", () => {
  it("绝对关系路径转相对，并展开 mc:AlternateContent 的 Fallback 文本", () => {
    const input = buildPptx({
      "_rels/.rels":
        '<Relationships><Relationship Target="/ppt/presentation.xml"/></Relationships>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Target="/ppt/slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p>' +
        '<mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath/></a14:m></mc:Choice>' +
        "<mc:Fallback><a:r><a:t>E = mc²</a:t></a:r></mc:Fallback></mc:AlternateContent>" +
        "</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
    });
    const output = normalizePptxForPreview(input);
    expect(output).not.toBe(input);
    const files = unzipSync(new Uint8Array(output));
    expect(strFromU8(files["_rels/.rels"]!)).toContain(
      'Target="ppt/presentation.xml"',
    );
    expect(strFromU8(files["ppt/_rels/presentation.xml.rels"]!)).toContain(
      'Target="slides/slide1.xml"',
    );
    const slide = strFromU8(files["ppt/slides/slide1.xml"]!);
    expect(slide).not.toContain("AlternateContent");
    expect(slide).toContain("E = mc²");
  });

  it("slide 关系早于 slideMaster 时重排，避免误把幻灯片当母版解析", () => {
    const input = buildPptx({
      "ppt/_rels/presentation.xml.rels":
        '<Relationships>' +
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide4.xml"/>' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
        "</Relationships>",
    });
    const output = normalizePptxForPreview(input);
    expect(output).not.toBe(input);
    const rels = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/_rels/presentation.xml.rels"]!,
    );
    expect(rels.indexOf("slideMaster1.xml")).toBeLessThan(
      rels.indexOf("slide4.xml"),
    );
  });

  it("展开分组并按 chOff/chExt 缩放坐标（嵌套分组累积变换）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="outer"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="1000" y="2000"/><a:ext cx="4000" cy="2000"/>' +
      '<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="direct"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="100"/></a:xfrm>' +
      "</p:spPr></p:sp>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="nested"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="500" y="500"/><a:ext cx="500" cy="500"/>' +
      '<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="5" name="inner"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm><a:off x="200" y="200"/><a:ext cx="100" cy="100"/></a:xfrm>' +
      "</p:spPr></p:sp></p:grpSp>" +
      "</p:grpSp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("grpSp");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const shapes = Array.from(doc.getElementsByTagNameNS("*", "sp"));
    expect(shapes).toHaveLength(2);
    const bounds = (shape: Element) => {
      const xfrm = shape.getElementsByTagNameNS("*", "xfrm")[0]!;
      const off = xfrm.getElementsByTagNameNS("*", "off")[0]!;
      const ext = xfrm.getElementsByTagNameNS("*", "ext")[0]!;
      return [
        off.getAttribute("x"),
        off.getAttribute("y"),
        ext.getAttribute("cx"),
        ext.getAttribute("cy"),
      ];
    };
    // 外层分组 x 缩放 4 倍、y 缩放 2 倍
    expect(bounds(shapes[0]!)).toEqual(["1400", "2400", "1200", "200"]);
    // 内层分组先缩放 0.5，再经外层变换
    expect(bounds(shapes[1]!)).toEqual(["3400", "3200", "200", "100"]);
  });

  it("竖排文本（bodyPr vert）逐字换行以保留竖排方向", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree><p:sp><p:txBody>" +
      '<a:bodyPr vert="eaVert"/>' +
      "<a:p><a:r><a:t>竖排</a:t></a:r><a:r><a:t>文字</a:t></a:r></a:p>" +
      "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const contents = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (node) => node.textContent,
    );
    expect(contents).toEqual(["竖\n排", "\n文\n字"]);
  });

  it("normAutofit lnSpcReduction 为缺少行距的段落补 100% 行距占位", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree><p:sp><p:txBody>" +
      '<a:bodyPr><a:normAutofit fontScale="80000" lnSpcReduction="10000"/></a:bodyPr>' +
      "<a:p><a:r><a:t>自动缩放文本</a:t></a:r></a:p>" +
      "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const lnSpc = doc.getElementsByTagNameNS("*", "lnSpc")[0];
    expect(lnSpc).toBeDefined();
    const spcPct = lnSpc?.getElementsByTagNameNS("*", "spcPct")[0];
    expect(spcPct?.getAttribute("val")).toBe("100000");
  });

  it("非 zip 输入原样返回", () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    expect(normalizePptxForPreview(buf)).toBe(buf);
  });
});

describe("inlinePptxBlobImages", () => {
  it("内联 0 字节 blob 图片时移除 image 元素，避免空 data URI 破图", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(new Uint8Array(0), {
          headers: { "content-type": "image/jpeg" },
        }),
    ) as unknown as typeof fetch;
    try {
      const svg =
        '<svg><g><image href="blob:http://localhost/empty" width="10" height="10"><title>broken</title></image></g>' +
        '<image href="data:image/png;base64,AAAA" width="5" height="5"/></svg>';
      const out = await inlinePptxBlobImages(svg);
      expect(out).not.toContain("blob:http://localhost/empty");
      expect(out).not.toMatch(/<image[^>]*href="data:[^",]*,\s*"/);
      expect(out).toContain('href="data:image/png;base64,AAAA"');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("将 SVG 中的 blob: 图片内联为 data URI", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([120]), {
          headers: { "content-type": "image/png" },
        }),
    ) as unknown as typeof fetch;
    try {
      const svg =
        '<svg><image href="blob:http://localhost/a" width="10" height="10"/></svg>';
      const out = await inlinePptxBlobImages(svg);
      expect(out).toContain("data:image/png;base64,");
      expect(out).not.toContain("blob:http://localhost/a");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
