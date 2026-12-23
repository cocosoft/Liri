import { describe, expect, it } from "vitest";
import { applyDocxBodyStyles, collectDocxBodyStyles } from "../docxBodyStyle";
import { parseDocxNumbering } from "../docxNumbering";
import { parseDocxStyles } from "../docxStyleModel";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const stylesXml =
  `${dec}<w:styles ${wNs}>` +
  '<w:style w:type="paragraph" w:styleId="ListPara"><w:pPr><w:numPr>' +
  '<w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
  '<w:style w:type="numbering" w:styleId="NumStyle"><w:pPr><w:numPr>' +
  '<w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
  "</w:styles>";

const numberingXml =
  `${dec}<w:numbering ${wNs}>` +
  '<w:abstractNum w:abstractNumId="0">' +
  '<w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1."/></w:lvl>' +
  '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%2."/></w:lvl>' +
  "</w:abstractNum>" +
  '<w:abstractNum w:abstractNumId="1">' +
  '<w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>' +
  "</w:abstractNum>" +
  '<w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="NumStyle"/></w:abstractNum>' +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  '<w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0">' +
  '<w:startOverride w:val="5"/></w:lvlOverride></w:num>' +
  '<w:num w:numId="3"><w:abstractNumId w:val="1"/></w:num>' +
  '<w:num w:numId="4"><w:abstractNumId w:val="2"/></w:num>' +
  "</w:numbering>";

function para(text: string, pPr: string): string {
  return `<w:p><w:pPr>${pPr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

const documentXml =
  `${dec}<w:document ${wNs}><w:body>` +
  para("one", '<w:pStyle w:val="ListPara"/>') +
  para("two", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
  para("sub", '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr>') +
  para("three", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
  para("sub2", '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr>') +
  para("override", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>') +
  para("bullet", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>') +
  para("linked", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr>') +
  para("none", '<w:numPr><w:numId w:val="0"/></w:numPr>') +
  "</w:body></w:document>";

describe("docxNumbering 编号与列表标记", () => {
  it("解析编号定义、样式关联与按层级累计/重置的序号", () => {
    const styles = parseDocxStyles(stylesXml);
    const numbering = parseDocxNumbering(numberingXml, styles);
    expect(numbering).toBeDefined();
    const { paragraphs } = collectDocxBodyStyles(
      documentXml,
      styles,
      numbering,
    );
    expect(paragraphs.map((p) => p.text)).toEqual([
      "one",
      "two",
      "sub",
      "three",
      "sub2",
      "override",
      "bullet",
      "linked",
      "none",
    ]);
    expect(paragraphs[0]?.list).toEqual({
      ordered: true,
      ordinal: 3,
      listStyleType: "lower-alpha",
    });
    expect(paragraphs[1]?.list).toEqual({
      ordered: true,
      ordinal: 4,
      listStyleType: "lower-alpha",
    });
    expect(paragraphs[2]?.list).toEqual({
      ordered: true,
      ordinal: 1,
      listStyleType: "upper-roman",
    });
    expect(paragraphs[3]?.list).toEqual({
      ordered: true,
      ordinal: 5,
      listStyleType: "lower-alpha",
    });
    // 高层级递增后，更深层级重新从起始值开始
    expect(paragraphs[4]?.list).toEqual({
      ordered: true,
      ordinal: 1,
      listStyleType: "upper-roman",
    });
    // lvlOverride/startOverride 覆盖起始值
    expect(paragraphs[5]?.list).toEqual({
      ordered: true,
      ordinal: 5,
      listStyleType: "lower-alpha",
    });
    expect(paragraphs[6]?.list).toEqual({ ordered: false });
    // numStyleLink 关联编号样式对应的编号定义
    expect(paragraphs[7]?.list).toEqual({
      ordered: true,
      ordinal: 3,
      listStyleType: "lower-alpha",
    });
    expect(paragraphs[8]?.list).toBeUndefined();
  });

  it("把列表起始值与编号格式回填到 mammoth 列表 DOM", () => {
    const styles = parseDocxStyles(stylesXml);
    const numbering = parseDocxNumbering(numberingXml, styles);
    const { paragraphs } = collectDocxBodyStyles(
      documentXml,
      styles,
      numbering,
    );
    const html =
      "<ol><li>one</li><li>two<ol><li>sub</li></ol></li>" +
      "<li>three<ol><li>sub2</li></ol></li></ol>" +
      "<ol><li>override</li></ol><ul><li>bullet</li></ul>" +
      "<ol><li>linked</li></ol><p>none</p>";
    const out = applyDocxBodyStyles(html, paragraphs);
    expect(out.match(/list-style-type:lower-alpha/g) ?? []).toHaveLength(5);
    expect(out.match(/list-style-type:upper-roman/g) ?? []).toHaveLength(2);
    expect(out).toContain('value="3"');
    expect(out).toContain('value="4"');
    expect(out).toContain('value="5"');
    expect(out.match(/value="1"/g) ?? []).toHaveLength(2);
    expect(out).toContain(">none</p>");
  });
});
