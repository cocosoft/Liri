import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  fillDocxPageTokens,
  normalizeDocxPageBreaks,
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
    "<w:sectPr>" +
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
    `<w:hdr ${wNs}><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>测试页眉</w:t></w:r></w:p></w:hdr>`;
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
    "word/footer1.xml": strToU8(footerXml),
  });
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
    expect(chrome.footerHtml).toContain("{{PAGE}}");
    expect(chrome.footerHtml).toContain("{{NUMPAGES}}");
    expect(chrome.footerHtml).not.toContain(">1<");
    expect(chrome.titlePage).toBe(false);
  });

  it("预补丁 pageBreakBefore：仅启用的段落插入分页符 run", () => {
    const { arrayBuffer } = prepareDocxPreview(makeDocx());
    const files = unzipSync(new Uint8Array(arrayBuffer));
    const xml = strFromU8(files["word/document.xml"]!);
    const inserted = xml.match(/<w:br w:type="page"\/>/g) ?? [];
    expect(inserted).toHaveLength(1);
    expect(xml).toContain("强制另起一页");
    expect(xml).toContain("不分页");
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

  it("页码占位符替换", () => {
    expect(
      fillDocxPageTokens("<div>第 {{PAGE}} 页 共 {{NUMPAGES}} 页</div>", 3, 9),
    ).toBe("<div>第 3 页 共 9 页</div>");
  });
});
