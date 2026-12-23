import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractPptxHiddenSlides } from "../pptxSlideMeta";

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

describe("extractPptxHiddenSlides", () => {
  it("按 presentation 顺序返回隐藏页标记（show=0/false）", () => {
    const input = buildPptx({
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>' +
        '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/>' +
        "</p:sldIdLst></p:presentation>",
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="rel">' +
        '<Relationship Id="rId1" Type="http://x/slide" Target="slides/slide2.xml"/>' +
        '<Relationship Id="rId2" Type="http://x/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId3" Type="http://x/slide" Target="slides/slide3.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide1.xml": '<p:sld xmlns:p="p" show="0"><p:cSld/></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld xmlns:p="p"><p:cSld/></p:sld>',
      "ppt/slides/slide3.xml": '<p:sld xmlns:p="p" show="false"><p:cSld/></p:sld>',
    });
    expect(extractPptxHiddenSlides(input)).toEqual([false, true, true]);
  });

  it("损坏或非 zip 输入返回空数组", () => {
    expect(extractPptxHiddenSlides(new Uint8Array([1, 2, 3]).buffer)).toEqual(
      [],
    );
  });
});
