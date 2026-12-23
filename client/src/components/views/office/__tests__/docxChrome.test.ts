import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  fillDocxPageTokens,
  formatDocxPageNumber,
  normalizeDocxPageBreaks,
  normalizeDocxSectionBreaks,
  prepareDocxPreview,
} from "../docxChrome";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const rNs = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function makeDocx(): ArrayBuffer {
  const documentXml =
    dec +
    `<w:document ${wNs} ${rNs}><w:body>` +
    '<w:p><w:r><w:t>第一页</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>强制另起一页</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pageBreakBefore w:val="0"/></w:pPr><w:r><w:t>不分页</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr><w:r><w:t>分节前</w:t></w:r></w:p>' +
    "<w:sectPr>" +
    '<w:pgSz w:w="16838" w:h="11906"/>' +
    '<w:pgMar w:top="1440" w:right="1800" w:bottom="1080" w:left="1800" w:header="720" w:footer="720"/>' +
    '<w:headerReference w:type="default" r:id="rId9"/>' +
    '<w:footerReference w:type="default" r:id="rId10"/>' +
    "</w:sectPr></w:body></w:document>";
  const relsXml =
    dec +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
    '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' +
    "</Relationships>";
  const headerXml =
    dec +
    `<w:hdr ${wNs} ${rNs} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>测试页眉</w:t></w:r></w:p>' +
    "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表左</w:t></w:r></w:p></w:tc>" +
    '<w:tc><w:p><w:r><w:drawing><wp:extent cx="914400" cy="274320"/><a:blip r:embed="rIdImg"/></w:drawing></w:r></w:p></w:tc>' +
    "</w:tr></w:tbl></w:hdr>";
  const headerRelsXml =
    dec +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>' +
    "</Relationships>";
  const footerXml =
    dec +
    `<w:ftr ${wNs}><w:p><w:pPr><w:jc w:val="center"/></w:pPr>` +
    "<w:r><w:t>第 </w:t></w:r>" +
    '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>PAGE</w:instrText><w:fldChar w:fldCharType="separate"/><w:t>1</w:t><w:fldChar w:fldCharType="end"/></w:r>' +
    "<w:r><w:t> 页 共 </w:t></w:r>" +
    '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>NUMPAGES</w:instrText><w:fldChar w:fldCharType="separate"/><w:t>1</w:t><w:fldChar w:fldCharType="end"/></w:r>' +
    "<w:r><w:t> 页</w:t></w:r></w:p></w:ftr>";
  const zipped = zipSync({
    "[Content_Types].xml": strToU8(dec + "<Types/>"),
    "_rels/.rels": strToU8(dec + "<Relationships/>"),
    "word/document.xml": strToU8(documentXml),
    "word/_rels/document.xml.rels": strToU8(relsXml),
    "word/header1.xml": strToU8(headerXml),
    "word/_rels/header1.xml.rels": strToU8(headerRelsXml),
    "word/media/logo.png": strToU8(new Uint8Array([137, 80, 78, 71])),
    "word/footer1.xml": strToU8(footerXml),
  });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

function makeDocxVariant(options: {
  documentXml: string;
  headerXml?: string;
  footerXml?: string;
  stylesXml?: string;
}): ArrayBuffer {
  const rels =
    dec +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    (options.headerXml
      ? '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
      : "") +
    (options.footerXml
      ? '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
      : "") +
    "</Relationships>";
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(dec + "<Types/>"),
    "_rels/.rels": strToU8(dec + "<Relationships/>"),
    "word/document.xml": strToU8(dec + options.documentXml),
    "word/_rels/document.xml.rels": strToU8(rels),
  };
  if (options.headerXml) {
    files["word/header1.xml"] = strToU8(dec + options.headerXml);
  }
  if (options.footerXml) {
    files["word/footer1.xml"] = strToU8(dec + options.footerXml);
  }
  if (options.stylesXml) {
    files["word/styles.xml"] = strToU8(dec + options.stylesXml);
  }
  const zipped = zipSync(files);
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("docxChrome 页眉页脚与分页符", () => {
  it("提取页眉页脚并把 PAGE / NUMPAGES 域转为占位符", () => {
    const { chrome } = prepareDocxPreview(makeDocx());
    expect(chrome.headerHtml).toContain("测试页眉");
    expect(chrome.headerHtml).toContain("text-align:center");
    expect(chrome.headerHtml).toContain("font-weight:700");
    expect(chrome.headerHtml).toContain("<table");
    expect(chrome.headerHtml).toContain("表左");
    expect(chrome.headerHtml).toContain("data:image/png;base64,");
    expect(chrome.footerHtml).toContain("{{PAGE}}");
    expect(chrome.footerHtml).toContain("{{NUMPAGES}}");
    expect(chrome.footerHtml).not.toContain(">1<");
    expect(chrome.titlePage).toBe(false);
    expect(chrome.pageWidth).toBe(1123);
    expect(chrome.pageHeight).toBe(794);
    expect(chrome.marginTop).toBe(96);
    expect(chrome.marginRight).toBe(120);
    expect(chrome.marginBottom).toBe(72);
    expect(chrome.marginLeft).toBe(120);
    expect(chrome.headerDistance).toBe(48);
    expect(chrome.footerDistance).toBe(48);
  });

  it("预补丁 pageBreakBefore 与分节符：启用的段落插入分页符 run", () => {
    const { arrayBuffer } = prepareDocxPreview(makeDocx());
    const files = unzipSync(new Uint8Array(arrayBuffer));
    const xml = strFromU8(files["word/document.xml"]!);
    const inserted = xml.match(/<w:br w:type="page"\/>/g) ?? [];
    expect(inserted).toHaveLength(2);
    expect(xml).toContain("强制另起一页");
    expect(xml).toContain("不分页");
    expect(xml).toContain("分节前");
  });

  it("归一化段落内分页标记为块级标记并保持前后文本顺序", () => {
    const out = normalizeDocxPageBreaks(
      '<p>前文<hr class="docx-page-break">后文</p><p>下一段</p>',
    );
    const beforeIdx = out.indexOf("前文");
    const markerIdx = out.indexOf('class="docx-page-break"');
    const afterIdx = out.indexOf("后文");
    expect(beforeIdx).toBeGreaterThanOrEqual(0);
    expect(markerIdx).toBeGreaterThan(beforeIdx);
    expect(afterIdx).toBeGreaterThan(markerIdx);
    expect(out).toContain("<p>下一段</p>");
    expect(out).not.toContain("<hr");
  });

  it("页码占位符替换（含罗马/字母页码格式）", () => {
    expect(
      fillDocxPageTokens("<div>第 {{PAGE}} 页 共 {{NUMPAGES}} 页</div>", 3, 9),
    ).toBe("<div>第 3 页 共 9 页</div>");
    expect(
      fillDocxPageTokens(
        "{{PAGE}} {{PAGE:upperRoman}} {{PAGE:lowerLetter}} {{NUMPAGES}}",
        4,
        9,
      ),
    ).toBe("4 IV d 9");
    expect(formatDocxPageNumber(9, "lowerRoman")).toBe("ix");
    expect(formatDocxPageNumber(27, "upperLetter")).toBe("AA");
  });

  it("页眉页脚支持制表位（左/中/右）、段落底边框与 PAGE 格式开关", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:p><w:pPr>` +
        '<w:tabs><w:tab w:pos="4762" w:val="center"/><w:tab w:pos="9524" w:val="right"/></w:tabs>' +
        '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="3" w:color="D9E2F3"/></w:pBdr>' +
        "</w:pPr>" +
        "<w:r><w:t>左</w:t></w:r><w:r><w:tab/><w:t>中</w:t></w:r><w:r><w:tab/><w:t>右</w:t></w:r></w:p></w:hdr>",
      footerXml:
        `<w:ftr ${wNs}><w:p><w:pPr><w:jc w:val="center"/></w:pPr>` +
        '<w:fldSimple w:instr=" PAGE \\* ROMAN "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "</w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/>" +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("display:grid");
    expect(chrome.headerHtml).toContain("justify-self:center");
    expect(chrome.headerHtml).toContain("border-bottom:1px solid #D9E2F3");
    expect(chrome.headerHtml).toContain("padding-bottom:4px");
    expect(chrome.footerHtml).toContain("{{PAGE:upperRoman}}");
    expect(fillDocxPageTokens(chrome.footerHtml!, 4, 9)).toContain("IV");
  });

  it("页眉页脚继承 styles.xml 中的段落制表位、字体与 run 样式", () => {
    const buffer = makeDocxVariant({
      stylesXml:
        `<w:styles ${wNs}>` +
        '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:hAnsi="Arial"/></w:rPr></w:rPrDefault></w:docDefaults>' +
        '<w:style w:type="paragraph" w:styleId="Normal"><w:rPr><w:sz w:val="20"/></w:rPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Header"><w:basedOn w:val="Normal"/><w:pPr>' +
        '<w:tabs><w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/></w:tabs>' +
        "</w:pPr></w:style>" +
        '<w:style w:type="paragraph" w:styleId="Footer"><w:basedOn w:val="Normal"/><w:rPr>' +
        "<w:b/><w:color w:val=\"6B7280\"/></w:rPr></w:style>" +
        "</w:styles>",
      headerXml:
        `<w:hdr ${wNs}><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr>` +
        "<w:r><w:t>左</w:t></w:r><w:r><w:tab/><w:t>中</w:t></w:r>" +
        "<w:r><w:tab/><w:t>右</w:t></w:r></w:p></w:hdr>",
      footerXml:
        `<w:ftr ${wNs}><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>` +
        '<w:r><w:t>第 </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "<w:r><w:t> 页</w:t></w:r></w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("display:grid");
    expect(chrome.headerHtml).toContain("justify-self:center");
    expect(chrome.headerHtml).toContain("font-family:'Arial'");
    expect(chrome.headerHtml).toContain("font-size:13.3px");
    expect(chrome.footerHtml).toContain("font-weight:700");
    expect(chrome.footerHtml).toContain("color:#6B7280");
    expect(chrome.footerHtml).toContain("{{PAGE}}");
  });

  it("多节文档按节解析页眉页脚与页码起始（封面节无页眉，正文节重新编号）", () => {
    const buffer = makeDocxVariant({
      headerXml: `<w:hdr ${wNs}><w:p><w:r><w:t>正文页眉</w:t></w:r></w:p></w:hdr>`,
      footerXml:
        `<w:ftr ${wNs}><w:p><w:r><w:t>第 </w:t></w:r>` +
        '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>PAGE</w:instrText><w:fldChar w:fldCharType="separate"/><w:t>1</w:t><w:fldChar w:fldCharType="end"/></w:r>' +
        "<w:r><w:t> 页</w:t></w:r></w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body>` +
        "<w:p><w:r><w:t>封面</w:t></w:r></w:p>" +
        '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1247" w:right="1134" w:bottom="1077" w:left="1134" w:header="624" w:footer="510"/>' +
        "</w:sectPr></w:pPr></w:p>" +
        "<w:p><w:r><w:t>正文</w:t></w:r></w:p>" +
        '<w:sectPr><w:pgNumType w:start="1" w:fmt="lowerRoman"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1247" w:right="1134" w:bottom="1077" w:left="1134" w:header="567" w:footer="482"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { arrayBuffer, chrome } = prepareDocxPreview(buffer);
    expect(chrome.sections).toHaveLength(2);
    expect(chrome.sections[0]?.headerHtml).toBeNull();
    expect(chrome.sections[0]?.footerHtml).toBeNull();
    expect(chrome.sections[1]?.headerHtml).toContain("正文页眉");
    expect(chrome.sections[1]?.pageNumberStart).toBe(1);
    expect(chrome.sections[1]?.pageNumberFormat).toBe("lowerRoman");
    expect(chrome.headerHtml).toContain("正文页眉");
    const xml = strFromU8(
      unzipSync(new Uint8Array(arrayBuffer))["word/document.xml"]!,
    );
    expect(xml).toContain("@@LIRI_SECTION_BREAK_1@@");
  });

  it("节标记段落归一化为零高度分节元素", () => {
    const out = normalizeDocxSectionBreaks(
      "<p>正文</p><p>@@LIRI_SECTION_BREAK_1@@</p><p>下一节</p>",
    );
    expect(out).toContain('class="docx-section-break"');
    expect(out).toContain('data-section-index="1"');
    expect(out).not.toContain("@@LIRI_SECTION_BREAK_");
    expect(out).toContain("<p>下一节</p>");
  });
});
