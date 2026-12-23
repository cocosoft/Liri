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

  it("非 zip 输入原样返回", () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    expect(normalizePptxForPreview(buf)).toBe(buf);
  });
});

describe("inlinePptxBlobImages", () => {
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
