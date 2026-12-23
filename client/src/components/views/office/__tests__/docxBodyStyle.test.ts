import { describe, expect, it } from "vitest";
import { applyDocxBodyStyles, collectDocxBodyParagraphs } from "../docxBodyStyle";
import { parseDocxStyles } from "../docxStyleModel";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function makeBodyXml(body: string): string {
  return `${dec}<w:document ${wNs}><w:body>${body}<w:sectPr/></w:body></w:document>`;
}

const stylesXml =
  `${dec}<w:styles ${wNs}>` +
  '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="21"/></w:rPr></w:rPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:styleId="Normal"><w:rPr><w:sz w:val="21"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:color w:val="1F4E79"/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="Emphasis"><w:rPr><w:i/><w:color w:val="008000"/></w:rPr></w:style>' +
  "</w:styles>";

describe("docxBodyStyle 正文样式回填", () => {
  it("解析段落对齐/段距/行距/字符缩进/边框与 run 直接格式和样式继承", () => {
    const documentXml = makeBodyXml(
      "<w:p><w:pPr>" +
        '<w:pStyle w:val="Normal"/>' +
        '<w:jc w:val="center"/>' +
        '<w:spacing w:before="120" w:after="60" w:line="360" w:lineRule="auto"/>' +
        '<w:ind w:left="360" w:firstLineChars="200"/>' +
        '<w:pBdr><w:bottom w:val="single" w:sz="6" w:color="112233"/></w:pBdr>' +
        "</w:pPr>" +
        '<w:r><w:rPr><w:rFonts w:eastAsia="黑体"/><w:sz w:val="24"/><w:color w:val="FF0000"/><w:highlight w:val="yellow"/></w:rPr>' +
        "<w:t>红字</w:t></w:r>" +
        '<w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t>强调</w:t></w:r>' +
        "</w:p>" +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>',
    );
    const styles = parseDocxStyles(stylesXml);
    const paragraphs = collectDocxBodyParagraphs(documentXml, styles);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.text).toBe("红字强调");
    expect(paragraphs[0]?.css).toContain("text-align:center");
    expect(paragraphs[0]?.css).toContain("margin-top:8px");
    expect(paragraphs[0]?.css).toContain("margin-bottom:4px");
    expect(paragraphs[0]?.css).toContain("line-height:1.5");
    expect(paragraphs[0]?.css).toContain("margin-left:24px");
    expect(paragraphs[0]?.css).toContain("text-indent:2em");
    expect(paragraphs[0]?.css).toContain("border-bottom:1px solid #112233");
    expect(paragraphs[0]?.runs[0]?.css).toContain("font-size:16px");
    expect(paragraphs[0]?.runs[0]?.css).toContain("font-family:'黑体'");
    expect(paragraphs[0]?.runs[0]?.css).toContain("color:#FF0000");
    expect(paragraphs[0]?.runs[0]?.css).toContain("background-color:#FFFF00");
    expect(paragraphs[0]?.runs[1]?.css).toContain("font-style:italic");
    expect(paragraphs[0]?.runs[1]?.css).toContain("color:#008000");
    expect(paragraphs[1]?.runs[0]?.css).toContain("font-weight:700");
    expect(paragraphs[1]?.runs[0]?.css).toContain("color:#1F4E79");
  });

  it("按文本对齐把段落与 run 样式回填到 mammoth HTML（含嵌套列表/表格）", () => {
    const documentXml = makeBodyXml(
      "<w:p><w:pPr><w:jc w:val=\"right\"/></w:pPr>" +
        '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>第一段</w:t></w:r>' +
        '<w:r><w:rPr><w:b/><w:color w:val="0000FF"/></w:rPr><w:t>加粗</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>' +
        '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>父项</w:t></w:r></w:p>' +
        "<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>子项</w:t></w:r></w:p>" +
        "<w:p><w:r><w:rPr><w:u w:val=\"single\"/></w:rPr><w:t>单元格</w:t></w:r></w:p>",
    );
    const styles = parseDocxStyles(stylesXml);
    const paragraphs = collectDocxBodyParagraphs(documentXml, styles);
    const input =
      "<p>第一段<strong>加粗</strong></p>" +
      "<h1>标题</h1>" +
      "<ul><li>父项<ul><li>子项</li></ul></li></ul>" +
      "<table><tbody><tr><td><p>单元格</p></td></tr></tbody></table>";
    const out = applyDocxBodyStyles(input, paragraphs);
    expect(out).toContain('<p style="text-align:right">');
    expect(out).toContain(
      '<span style="font-size:14px;font-family:\'宋体\', \'Microsoft YaHei\', sans-serif;color:#FF0000">第一段</span>',
    );
    expect(out).toContain(
      '<strong><span style="font-weight:700;font-size:14px;font-family:\'宋体\', \'Microsoft YaHei\', sans-serif;color:#0000FF">加粗</span></strong>',
    );
    expect(out).toContain(
      '<h1><span style="font-weight:700;font-size:14px;font-family:\'宋体\', \'Microsoft YaHei\', sans-serif;color:#1F4E79">标题</span></h1>',
    );
    // 嵌套列表：父 li 只消费自身文本，子 li 独立匹配
    expect(out).toMatch(/<li[^>]*><span style="font-weight:700[^"]*">父项<\/span><ul>/);
    expect(out).toMatch(/<li[^>]*><span style="font-style:italic[^"]*">子项<\/span><\/li>/);
    expect(out).toContain("text-decoration:underline");
    expect(out).toContain(">单元格</span>");
  });

  it("文本不一致时不误改 HTML", () => {
    const documentXml = makeBodyXml(
      "<w:p><w:r><w:rPr><w:color w:val=\"FF0000\"/></w:rPr><w:t>原文</w:t></w:r></w:p>",
    );
    const paragraphs = collectDocxBodyParagraphs(documentXml, parseDocxStyles(stylesXml));
    const out = applyDocxBodyStyles("<p>完全不同的内容</p>", paragraphs);
    expect(out).toBe("<p>完全不同的内容</p>");
  });
});
