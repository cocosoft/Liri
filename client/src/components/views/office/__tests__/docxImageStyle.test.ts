import { describe, expect, it } from "vitest";
import { collectDocxBodyStyles } from "../docxBodyStyle";
import {
  applyDocxBodyImages,
  parseDocxImageElement,
  parseVmlShapeSize,
} from "../docxImageStyle";
import { parseDocxStyles } from "../docxStyleModel";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const nsAttrs =
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:v="urn:schemas-microsoft-com:vml" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

const margins = { left: 96, top: 72, right: 120, bottom: 90 };

describe("docxImageStyle 图片尺寸与浮动定位", () => {
  it("解析 inline 图片 extent 与 anchor 浮动定位", () => {
    const xml =
      `${dec}<w:document ${wNs} ${nsAttrs}><w:body><w:p><w:r>` +
      "<w:drawing><wp:inline><wp:extent cx=\"1905000\" cy=\"952500\"/>" +
      '<a:graphic><a:graphicData><a:blip r:embed="rId1"/></a:graphicData></a:graphic>' +
      "</wp:inline></w:drawing></w:r></w:p>" +
      "<w:p><w:r><w:drawing><wp:anchor behindDoc=\"1\">" +
      '<wp:extent cx="952500" cy="476250"/>' +
      '<wp:positionH relativeFrom="page"><wp:posOffset>952500</wp:posOffset></wp:positionH>' +
      '<wp:positionV relativeFrom="margin"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
      '<a:graphic><a:graphicData><a:blip r:embed="rId2"/></a:graphicData></a:graphic>' +
      "</wp:anchor></w:drawing></w:r></w:p></w:body></w:document>";
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const drawings = Array.from(doc.getElementsByTagNameNS("*", "drawing"));
    const inline = parseDocxImageElement(drawings[0]!);
    expect(inline).toEqual({ kind: "inline", widthPx: 200, heightPx: 100 });
    const anchor = parseDocxImageElement(drawings[1]!);
    expect(anchor).toMatchObject({
      kind: "anchor",
      widthPx: 100,
      heightPx: 50,
      behindText: true,
      posH: { relativeFrom: "page", offsetPx: 100 },
      posV: { relativeFrom: "margin", offsetPx: 0 },
    });
    expect(parseVmlShapeSize("width:120pt;height:24pt")).toEqual({
      widthPx: 160,
      heightPx: 32,
    });
  });

  it("回填 inline 真实尺寸、anchor 绝对定位与 EMF/WMF 占位提示", () => {
    const html =
      '<p><img src="data:image/png;base64,AAA"></p>' +
      '<p><img src="data:image/png;base64,BBB"></p>' +
      '<p><img src="data:image/x-emf;base64,CCC"></p>' +
      '<p><img src="data:image/x-wmf;base64,DDD"></p>';
    const images = [
      { kind: "inline" as const, widthPx: 200, heightPx: 100 },
      {
        kind: "anchor" as const,
        widthPx: 100,
        heightPx: 50,
        posH: { relativeFrom: "page", offsetPx: 100 },
        posV: { relativeFrom: "margin", offsetPx: 0 },
        behindText: true,
      },
    ];
    const out = applyDocxBodyImages(html, images, margins);
    expect(out).toContain(
      'style="width:200px;height:auto;aspect-ratio:200 / 100"',
    );
    expect(out).toContain("position:absolute;display:block;margin:0;max-width:none;z-index:-1");
    expect(out).toContain("left:100px");
    expect(out).toContain("top:72px");
    expect(out).toContain("width:100px;height:auto;aspect-ratio:100 / 50");
    expect(out).toContain("[EMF 图片]");
    expect(out).toContain("[WMF 图片]");
    expect(out).not.toContain("image/x-emf");
  });

  it("从 document.xml 按顺序提取 DrawingML 与 VML 图片（忽略文本框图形）", () => {
    const xml =
      `${dec}<w:document ${wNs} ${nsAttrs}><w:body>` +
      "<w:p><w:r><w:drawing><wp:inline><wp:extent cx=\"1905000\" cy=\"952500\"/>" +
      '<a:graphic><a:graphicData><a:blip r:embed="rId1"/></a:graphicData></a:graphic>' +
      "</wp:inline></w:drawing></w:r></w:p>" +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="95250" cy="95250"/>' +
      "<a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>" +
      "<w:p><w:r><w:t>文本框</w:t></w:r></w:p>" +
      "</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic>" +
      "</wp:inline></w:drawing></w:r></w:p>" +
      '<w:p><w:r><w:pict><v:shape style="width:120pt;height:24pt">' +
      '<v:imagedata r:id="rId2"/></v:shape></w:pict></w:r></w:p>' +
      "</w:body></w:document>";
    const { images, paragraphs } = collectDocxBodyStyles(
      xml,
      parseDocxStyles(undefined),
    );
    expect(paragraphs).toHaveLength(3);
    expect(images).toEqual([
      { kind: "inline", widthPx: 200, heightPx: 100 },
      { kind: "inline", widthPx: 160, heightPx: 32 },
    ]);
  });
});
