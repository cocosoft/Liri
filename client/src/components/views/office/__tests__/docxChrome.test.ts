import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  collectDocxStyleRefsByPage,
  fillDocxPageTokens,
  formatDocxPageNumber,
  normalizeDocxPageBreaks,
  normalizeDocxSectionBreaks,
  normalizeDocxStyleListHierarchy,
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
  headerRelsXml?: string;
  extraFiles?: Record<string, Uint8Array>;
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
  if (options.headerRelsXml) {
    files["word/_rels/header1.xml.rels"] = strToU8(
      dec + options.headerRelsXml,
    );
  }
  if (options.extraFiles) {
    Object.assign(files, options.extraFiles);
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

  it("页码占位符替换（含罗马/字母/中文页码格式与 SECTIONPAGES）", () => {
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
    expect(formatDocxPageNumber(105, "chineseCountingThousand")).toBe("一百零五");
    expect(formatDocxPageNumber(21, "chineseCounting")).toBe("二十一");
    expect(formatDocxPageNumber(10, "chineseCounting")).toBe("十");
    expect(
      fillDocxPageTokens(
        "{{PAGE}}/{{SECTIONPAGES}}/{{NUMPAGES}}",
        3,
        9,
        "chineseCounting",
        12,
      ),
    ).toBe("三/十二/九");
  });

  it("解析中文页码格式并识别 SECTIONPAGES 域", () => {
    const buffer = makeDocxVariant({
      footerXml:
        `<w:ftr ${wNs}><w:p>` +
        '<w:fldSimple w:instr=" SECTIONPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "</w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgNumType w:fmt="chineseCounting" w:start="1"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.pageNumberFormat).toBe("chineseCounting");
    expect(chrome.footerHtml).toContain("{{SECTIONPAGES}}");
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

  it("按各制表位对齐方式定位页眉页脚文字（支持前导 tab 右对齐与左+中两段）", () => {
    const buffer = makeDocxVariant({
      stylesXml:
        `<w:styles ${wNs}>` +
        '<w:style w:type="paragraph" w:styleId="Header"><w:pPr><w:tabs>' +
        '<w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/>' +
        "</w:tabs></w:pPr></w:style>" +
        '<w:style w:type="paragraph" w:styleId="Footer"><w:pPr><w:tabs>' +
        '<w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/>' +
        "</w:tabs></w:pPr></w:style></w:styles>",
      headerXml:
        `<w:hdr ${wNs}><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr>` +
        "<w:r><w:t>左</w:t></w:r><w:r><w:tab/><w:t>中</w:t></w:r></w:p></w:hdr>",
      footerXml:
        `<w:ftr ${wNs}><w:p><w:pPr><w:pStyle w:val="Footer"/><w:tabs>` +
        '<w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr>' +
        "<w:r><w:tab/><w:t>第 1 页</w:t></w:r></w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain(
      '<span style="justify-self:center;text-align:center">中</span>',
    );
    expect(chrome.headerHtml).not.toContain(
      '<span style="justify-self:end;text-align:right">中</span>',
    );
    expect(chrome.footerHtml).toContain(
      '<span style="justify-self:end;text-align:right">第 1 页</span>',
    );
  });

  it("复杂 PAGE 域占位符继承结果 run 的字体/颜色/字号格式", () => {
    const buffer = makeDocxVariant({
      footerXml:
        `<w:ftr ${wNs}><w:p>` +
        "<w:r><w:t>第 </w:t></w:r>" +
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
        "<w:r><w:instrText> PAGE </w:instrText></w:r>" +
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
        '<w:r><w:rPr><w:b/><w:color w:val="FF0000"/><w:sz w:val="28"/></w:rPr><w:t>1</w:t></w:r>' +
        '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
        "<w:r><w:t> 页</w:t></w:r></w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.footerHtml).toContain(
      '<span style="font-weight:700;font-size:18.7px;color:#FF0000">{{PAGE}}</span>',
    );
    expect(chrome.footerHtml).not.toContain(">1<");
  });

  it("页眉页脚段落支持左右缩进与首行/悬挂缩进", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}>` +
        '<w:p><w:pPr><w:ind w:left="720" w:right="360" w:firstLine="240"/></w:pPr>' +
        "<w:r><w:t>首行缩进</w:t></w:r></w:p>" +
        '<w:p><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>' +
        "<w:r><w:t>悬挂缩进</w:t></w:r></w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain(
      "margin-left:48px;margin-right:24px;text-indent:16px",
    );
    expect(chrome.headerHtml).toContain("margin-left:48px;text-indent:-24px");
  });

  it("页眉页脚表格支持列宽/合并单元格/对齐/行高/底纹边框", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:tbl>` +
        '<w:tblPr><w:tblW w:w="9360" w:type="dxa"/><w:jc w:val="center"/></w:tblPr>' +
        '<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6360"/></w:tblGrid>' +
        '<w:tr><w:trPr><w:trHeight w:val="600"/></w:trPr>' +
        '<w:tc><w:tcPr><w:tcW w:w="9360" w:type="dxa"/><w:gridSpan w:val="2"/>' +
        '<w:vAlign w:val="center"/><w:shd w:fill="D9E2F3"/>' +
        '<w:tcBorders><w:bottom w:val="single" w:sz="6" w:color="112233"/></w:tcBorders>' +
        "</w:tcPr><w:p><w:r><w:t>标题格</w:t></w:r></w:p></w:tc></w:tr>" +
        '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/><w:vAlign w:val="bottom"/></w:tcPr>' +
        "<w:p><w:r><w:t>左侧纵向</w:t></w:r></w:p></w:tc>" +
        '<w:tc><w:tcPr><w:vAlign w:val="top"/></w:tcPr><w:p><w:r><w:t>右上</w:t></w:r></w:p></w:tc></w:tr>' +
        "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>" +
        "<w:tc><w:p><w:r><w:t>右下</w:t></w:r></w:p></w:tc></w:tr>" +
        "</w:tbl></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain(
      '<colgroup><col style="width:200px"><col style="width:424px"></colgroup>',
    );
    expect(chrome.headerHtml).toContain("width:624px");
    expect(chrome.headerHtml).toContain("margin-left:auto;margin-right:auto");
    expect(chrome.headerHtml).toContain('height:40px');
    expect(chrome.headerHtml).toContain('colspan="2"');
    expect(chrome.headerHtml).toContain("background-color:#D9E2F3");
    expect(chrome.headerHtml).toContain("border-bottom:1px solid #112233");
    expect(chrome.headerHtml).toContain("vertical-align:middle");
    expect(chrome.headerHtml).toContain("vertical-align:bottom");
    expect(chrome.headerHtml).toContain("vertical-align:top");
    expect(chrome.headerHtml).toContain('rowspan="2"');
    expect(chrome.headerHtml?.match(/左侧纵向/g) ?? []).toHaveLength(1);
    expect(chrome.headerHtml).toContain("右下");
  });

  it("页眉页脚渲染 DrawingML 文本框内容", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ` +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
        "<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>" +
        "<w:p><w:r><w:t>文本框页眉</w:t></w:r></w:p>" +
        "</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>" +
        "</w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("文本框页眉");
  });

  it("页眉页脚空段落仅有边框时仍渲染分隔线，并支持 VML 图片", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs} ${rNs} xmlns:v="urn:schemas-microsoft-com:vml">` +
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:color="D9E2F3"/></w:pBdr></w:pPr></w:p>' +
        '<w:p><w:r><w:pict><v:shape style="width:120pt;height:24pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict></w:r></w:p>' +
        "</w:hdr>",
      headerRelsXml:
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>' +
        "</Relationships>",
      extraFiles: { "word/media/logo.png": strToU8("PNGDATA") },
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("border-bottom:1px solid #D9E2F3");
    expect(chrome.headerHtml).toContain("data:image/png;base64,");
    expect(chrome.headerHtml).toContain("height:32px");
    expect(chrome.headerHtml).toContain("width:160px");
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

  it("奇偶页分节符在标记中保留类型", () => {
    const buffer = makeDocxVariant({
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body>` +
        '<w:p><w:pPr><w:sectPr><w:type w:val="oddPage"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/></w:sectPr></w:pPr>' +
        "<w:r><w:t>第一节</w:t></w:r></w:p>" +
        "<w:p><w:r><w:t>第二节</w:t></w:r></w:p>" +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { arrayBuffer } = prepareDocxPreview(buffer);
    const xml = strFromU8(
      unzipSync(new Uint8Array(arrayBuffer))["word/document.xml"]!,
    );
    expect(xml).toContain("@@LIRI_SECTION_BREAK_1:oddPage@@");
  });

  it("节标记段落归一化为零高度分节元素（含奇偶页分节类型）", () => {
    const out = normalizeDocxSectionBreaks(
      "<p>正文</p><p>@@LIRI_SECTION_BREAK_1@@</p><p>下一节</p>",
    );
    expect(out).toContain('class="docx-section-break"');
    expect(out).toContain('data-section-index="1"');
    expect(out).not.toContain("@@LIRI_SECTION_BREAK_");
    expect(out).toContain("<p>下一节</p>");
    const oddOut = normalizeDocxSectionBreaks(
      "<p>正文</p><p>@@LIRI_SECTION_BREAK_1:oddPage@@</p>",
    );
    expect(oddOut).toContain('data-section-break-type="oddPage"');
  });

  it("页码域支持补零格式与 NUMPAGES/SECTIONPAGES 格式开关", () => {
    const buffer = makeDocxVariant({
      footerXml:
        `<w:ftr ${wNs}><w:p>` +
        '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        '<w:fldSimple w:instr=" NUMPAGES \\* ROMAN "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        '<w:fldSimple w:instr=" SECTIONPAGES \\* ARABIC "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "</w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgNumType w:fmt="decimalZero" w:start="1"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.pageNumberFormat).toBe("decimalZero");
    expect(chrome.footerHtml).toContain("{{PAGE}}");
    expect(chrome.footerHtml).toContain("{{NUMPAGES:upperRoman}}");
    expect(chrome.footerHtml).toContain("{{SECTIONPAGES:decimal}}");
    expect(formatDocxPageNumber(5, "decimalZero")).toBe("05");
    expect(formatDocxPageNumber(12, "decimalZero")).toBe("12");
    expect(fillDocxPageTokens("{{PAGE}}", 5, 9, "decimalZero")).toBe("05");
    expect(
      fillDocxPageTokens(
        "{{NUMPAGES:upperRoman}}/{{SECTIONPAGES:decimalZero}}",
        5,
        9,
        undefined,
        3,
      ),
    ).toBe("IX/03");
  });

  it("页眉页脚表格支持单元格边距与内框线", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:tbl>` +
        "<w:tblPr><w:tblBorders>" +
        '<w:top w:val="single" w:sz="6" w:color="000000"/>' +
        '<w:insideH w:val="single" w:sz="6" w:color="112233"/>' +
        '<w:insideV w:val="single" w:sz="6" w:color="445566"/>' +
        "</w:tblBorders><w:tblCellMar>" +
        '<w:top w:w="40" w:type="dxa"/><w:left w:w="200" w:type="dxa"/>' +
        '<w:bottom w:w="20" w:type="dxa"/><w:right w:w="100" w:type="dxa"/>' +
        "</w:tblCellMar></w:tblPr>" +
        "<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>" +
        '<w:tc><w:tcPr><w:tcMar><w:left w:w="60" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tcMar></w:tcPr>' +
        "<w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>" +
        "<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc>" +
        '<w:tc><w:tcPr><w:tcMar><w:top w:type="nil"/></w:tcMar></w:tcPr>' +
        "<w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr>" +
        "</w:tbl></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    const html = chrome.headerHtml!;
    expect(html).toContain("padding:2.7px 6.7px 1.3px 13.3px");
    expect(html).toContain("padding:2.7px 0px 1.3px 4px");
    expect(html).toContain("padding:0px 6.7px 1.3px 13.3px");
    // 仅首行单元格有内横线，仅非末列单元格有内竖线，且列尾不重复描边
    expect(html.match(/border-bottom:1px solid #112233/g) ?? []).toHaveLength(2);
    expect(html.match(/border-right:1px solid #445566/g) ?? []).toHaveLength(2);
  });

  it("页眉页脚段落支持行距（倍数/固定值/最小值）与段前段后间距", () => {
    const buffer = makeDocxVariant({
      stylesXml:
        `<w:styles ${wNs}>` +
        '<w:style w:type="paragraph" w:styleId="Header"><w:pPr>' +
        '<w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:style></w:styles>',
      headerXml:
        `<w:hdr ${wNs}>` +
        "<w:p><w:pPr><w:pStyle w:val=\"Header\"/></w:pPr><w:r><w:t>一点五倍行距</w:t></w:r></w:p>" +
        '<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact" w:before="120" w:after="60"/></w:pPr>' +
        "<w:r><w:t>固定行距</w:t></w:r></w:p>" +
        '<w:p><w:pPr><w:spacing w:line="300" w:lineRule="atLeast"/></w:pPr>' +
        "<w:r><w:t>最小行距</w:t></w:r></w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    const html = chrome.headerHtml!;
    expect(html).toContain("line-height:1.5");
    expect(html).toContain("margin-top:8px;margin-bottom:4px;line-height:26.7px");
    expect(html).toContain("line-height:20px");
  });

  it("页眉页脚段落标记字符属性（pPr/rPr）参与 run 样式继承", () => {
    const buffer = makeDocxVariant({
      stylesXml:
        `<w:styles ${wNs}>` +
        '<w:style w:type="paragraph" w:styleId="Header"><w:rPr>' +
        '<w:color w:val="00FF00"/><w:i/></w:rPr></w:style></w:styles>',
      headerXml:
        `<w:hdr ${wNs}>` +
        '<w:p><w:pPr><w:pStyle w:val="Header"/><w:rPr>' +
        '<w:b/><w:color w:val="FF0000"/><w:sz w:val="24"/></w:rPr></w:pPr>' +
        "<w:r><w:t>段落级格式</w:t></w:r></w:p>" +
        '<w:p><w:pPr><w:rPr><w:color w:val="FF0000"/></w:rPr></w:pPr>' +
        '<w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>run 覆盖</w:t></w:r></w:p></w:hdr>',
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    const html = chrome.headerHtml!;
    expect(html).toContain(
      '<span style="font-weight:700;font-style:italic;font-size:16px;color:#FF0000">段落级格式</span>',
    );
    expect(html).toContain(
      '<span style="color:#0000FF">run 覆盖</span>',
    );
  });

  it("支持带横线页码与带圈页码格式（pgNumType 与域格式开关）", () => {
    const buffer = makeDocxVariant({
      footerXml:
        `<w:ftr ${wNs}><w:p>` +
        '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        '<w:fldSimple w:instr=" NUMPAGES \\* ArabicDash "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "</w:p></w:ftr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgNumType w:fmt="decimalEnclosedCircle" w:start="1"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.pageNumberFormat).toBe("decimalEnclosedCircle");
    expect(chrome.footerHtml).toContain("{{NUMPAGES:numberInDash}}");
    expect(formatDocxPageNumber(3, "numberInDash")).toBe("-3-");
    expect(formatDocxPageNumber(1, "decimalEnclosedCircle")).toBe("①");
    expect(formatDocxPageNumber(20, "decimalEnclosedCircle")).toBe("⑳");
    expect(formatDocxPageNumber(21, "decimalEnclosedCircle")).toBe("㉑");
    expect(formatDocxPageNumber(51, "decimalEnclosedCircle")).toBe("51");
    expect(
      fillDocxPageTokens(chrome.footerHtml!, 3, 12, "decimalEnclosedCircle"),
    ).toContain("③-12-");
  });

  it("页眉页脚 run 支持上下标、大小写、删除线与高亮/底纹", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:p>` +
        '<w:r><w:rPr><w:caps/><w:highlight w:val="yellow"/></w:rPr><w:t>acme</w:t></w:r>' +
        '<w:r><w:rPr><w:vertAlign w:val="superscript"/><w:shd w:fill="00FF00"/></w:rPr><w:t>2</w:t></w:r>' +
        '<w:r><w:rPr><w:smallCaps/><w:dstrike/><w:u w:val="single"/></w:rPr><w:t>sub</w:t></w:r>' +
        "</w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    const html = chrome.headerHtml!;
    expect(html).toContain(
      '<span style="text-transform:uppercase;background-color:#FFFF00">acme</span>',
    );
    expect(html).toContain(
      '<span style="vertical-align:super;background-color:#00FF00">2</span>',
    );
    expect(html).toContain(
      '<span style="text-decoration:underline line-through;font-variant:small-caps">sub</span>',
    );
  });

  it("页眉页脚 mc:AlternateContent 只渲染优先分支，避免图文重复", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs} ` +
        'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
        'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
        'xmlns:v="urn:schemas-microsoft-com:vml">' +
        "<w:p><w:r><mc:AlternateContent>" +
        '<mc:Choice Requires="wps"><w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx>' +
        "<w:txbxContent><w:p><w:r><w:t>新式文本框</w:t></w:r></w:p></w:txbxContent>" +
        "</wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>" +
        "<mc:Fallback><w:pict><v:shape><v:textbox>" +
        "<w:txbxContent><w:p><w:r><w:t>旧式文本框</w:t></w:r></w:p></w:txbxContent>" +
        "</v:textbox></v:shape></w:pict></mc:Fallback>" +
        "</mc:AlternateContent></w:r></w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    const html = chrome.headerHtml!;
    expect(html).toContain("新式文本框");
    expect(html).not.toContain("旧式文本框");
  });

  it("页眉页脚图片按 extent 真实尺寸渲染，EMF/WMF 以占位提示替代破图", () => {
    const drawingHeader =
      `<w:hdr ${wNs} ${rNs} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ` +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<w:p><w:r><w:drawing><wp:inline>" +
      '<wp:extent cx="3600000" cy="1800000"/>' +
      '<a:graphic><a:graphicData><a:blip r:embed="rIdImg"/></a:graphicData></a:graphic>' +
      "</wp:inline></w:drawing></w:r></w:p></w:hdr>";
    const rels =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>' +
      "</Relationships>";
    const buffer = makeDocxVariant({
      headerXml: drawingHeader,
      headerRelsXml: rels,
      extraFiles: { "word/media/logo.png": strToU8("PNGDATA") },
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("width:378px;height:189px");

    const emfBuffer = makeDocxVariant({
      headerXml: drawingHeader,
      headerRelsXml: rels.replaceAll("logo.png", "logo.emf"),
      extraFiles: { "word/media/logo.emf": strToU8("EMFDATA") },
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const emf = prepareDocxPreview(emfBuffer);
    expect(emf.chrome.headerHtml).toContain("EMF 图片");
    expect(emf.chrome.headerHtml).not.toContain("<img");
  });

  it("页眉页脚支持 STYLEREF/SECTION 域占位，并按页标题/节号填充", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:p>` +
        '<w:fldSimple w:instr=" STYLEREF &quot;Heading 1&quot; "><w:r><w:t>旧标题</w:t></w:r></w:fldSimple>' +
        '<w:r><w:t> / </w:t></w:r>' +
        '<w:fldSimple w:instr=" SECTION "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
        "</w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain(
      "{{STYLEREF:style:heading 1|旧标题}}",
    );
    expect(chrome.headerHtml).toContain("{{SECTION|1}}");

    const pageRefs = collectDocxStyleRefsByPage([
      "<h1>第一章</h1><p>内容</p>",
      "<p>续页</p>",
      "<h1>第二章</h1><p>内容</p>",
    ]);
    expect(pageRefs.map((refs) => refs.get("style:heading 1"))).toEqual([
      "第一章",
      "第一章",
      "第二章",
    ]);
    const filled = fillDocxPageTokens(
      chrome.headerHtml!,
      2,
      5,
      undefined,
      5,
      { styleRefs: pageRefs[1], sectionNumber: 2 },
    );
    expect(filled).toContain("第一章 / 2");

    const noContext = fillDocxPageTokens(
      chrome.headerHtml!,
      2,
      5,
      undefined,
      5,
    );
    expect(noContext).toContain("旧标题 / 1");
  });

  it("复杂 STYLEREF 域保留缓存结果回退文本且不泄漏内部标记", () => {
    const buffer = makeDocxVariant({
      headerXml:
        `<w:hdr ${wNs}><w:p>` +
        '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>STYLEREF "Heading 1"</w:instrText><w:fldChar w:fldCharType="separate"/></w:r>' +
        '<w:r><w:rPr><w:b/></w:rPr><w:t>旧标题</w:t></w:r>' +
        '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
        "</w:p></w:hdr>",
      documentXml:
        `<w:document ${wNs} ${rNs}><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p>` +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>' +
        '<w:headerReference w:type="default" r:id="rId9"/></w:sectPr>' +
        "</w:body></w:document>",
    });
    const { chrome } = prepareDocxPreview(buffer);
    expect(chrome.headerHtml).toContain("{{STYLEREF:style:heading 1|旧标题}}");
    expect(chrome.headerHtml).not.toContain("@@DOCX_FIELD_");
    expect(
      fillDocxPageTokens(chrome.headerHtml!, 1, 3, undefined, 3),
    ).toContain("旧标题");
  });

  it("样式驱动的多级列表归一为显式 numPr 并补齐 abstractNum 层级", () => {
    const documentXml =
      dec +
      `<w:document ${wNs}><w:body>` +
      '<w:p><w:pPr><w:pStyle w:val="ListBullet"/></w:pPr><w:r><w:t>一级</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="ListBullet2"/></w:pPr><w:r><w:t>二级</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="ListBullet3"/></w:pPr><w:r><w:t>三级</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="ListNumber"/></w:pPr><w:r><w:t>编号一</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="ListNumber2"/></w:pPr><w:r><w:t>编号二</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>正文</w:t></w:r></w:p>' +
      "</w:body></w:document>";
    const stylesXml =
      dec +
      `<w:styles ${wNs}>` +
      '<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="ListBullet2"><w:name w:val="List Bullet 2"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="ListBullet3"><w:name w:val="List Bullet 3"/><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:numId w:val="5"/></w:numPr></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="ListNumber2"><w:name w:val="List Number 2"/><w:pPr><w:numPr><w:numId w:val="6"/></w:numPr></w:pPr></w:style>' +
      "</w:styles>";
    const numberingXml =
      dec +
      `<w:numbering ${wNs}>` +
      '<w:abstractNum w:abstractNumId="8"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>' +
      '<w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="8"/></w:num>' +
      '<w:num w:numId="2"><w:abstractNumId w:val="6"/></w:num>' +
      '<w:num w:numId="3"><w:abstractNumId w:val="5"/></w:num>' +
      '<w:num w:numId="5"><w:abstractNumId w:val="7"/></w:num>' +
      '<w:num w:numId="6"><w:abstractNumId w:val="3"/></w:num>' +
      "</w:numbering>";

    const result = normalizeDocxStyleListHierarchy(
      documentXml,
      stylesXml,
      numberingXml,
    );

    expect(result.changed).toBe(true);
    expect(result.documentXml).not.toContain("ListBullet2");
    expect(result.documentXml).toContain(
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>',
    );
    expect(result.documentXml).toContain(
      '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr>',
    );
    expect(result.documentXml).toContain(
      '<w:numPr><w:ilvl w:val="2"/><w:numId w:val="1"/></w:numPr>',
    );
    expect(result.documentXml).toContain(
      '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr>',
    );
    expect(result.documentXml).toContain("<w:r><w:t>正文</w:t></w:r>");
    expect(result.numberingXml).toContain('<w:lvl w:ilvl="1">');
    expect(result.numberingXml).toContain('<w:lvl w:ilvl="2">');
  });
});
