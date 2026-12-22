// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractPptxNotes } from "../pptxNotes";

function buildPptx(entries: Record<string, string>): ArrayBuffer {
  const files: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) {
    files[name] = strToU8(content);
  }
  const zipped = zipSync(files);
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_RELS_NS =
  "http://schemas.openxmlformats.org/package/2006/relationships";
const BREAK_SLIDE_TYPE = `${R_NS}/slide`;
const NOTES_SLIDE_TYPE = `${R_NS}/notesSlide`;

describe("extractPptxNotes（PPTX 演讲者备注）", () => {
  it("按 presentation.xml 的 sldIdLst 顺序对齐备注，排除页码占位符", () => {
    const input = buildPptx({
      "ppt/presentation.xml": `<p:presentation xmlns:p="${P_NS}" xmlns:r="${R_NS}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="${PKG_RELS_NS}"><Relationship Id="rId2" Type="${BREAK_SLIDE_TYPE}" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="${BREAK_SLIDE_TYPE}" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<p:sld xmlns:p="${P_NS}"/>`,
      "ppt/slides/slide2.xml": `<p:sld xmlns:p="${P_NS}"/>`,
      "ppt/slides/_rels/slide2.xml.rels": `<Relationships xmlns="${PKG_RELS_NS}"><Relationship Id="rId1" Type="${NOTES_SLIDE_TYPE}" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      "ppt/notesSlides/notesSlide1.xml": `<p:notes xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第一段备注</a:t></a:r></a:p><a:p><a:r><a:t>第二段</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    });

    expect(extractPptxNotes(input)).toEqual(["第一段备注\n第二段", ""]);
  });

  it("缺少 presentation.xml 时按 slide 序号顺序兜底", () => {
    const input = buildPptx({
      "ppt/slides/slide1.xml": `<p:sld xmlns:p="${P_NS}"/>`,
      "ppt/slides/slide2.xml": `<p:sld xmlns:p="${P_NS}"/>`,
      "ppt/slides/_rels/slide1.xml.rels": `<Relationships xmlns="${PKG_RELS_NS}"><Relationship Id="rId1" Type="${NOTES_SLIDE_TYPE}" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      "ppt/notesSlides/notesSlide1.xml": `<p:notes xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>备注一</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    });
    expect(extractPptxNotes(input)).toEqual(["备注一", ""]);
  });

  it("非 zip 或损坏输入返回空数组", () => {
    expect(extractPptxNotes(new Uint8Array([1, 2, 3]).buffer)).toEqual([]);
  });
});
