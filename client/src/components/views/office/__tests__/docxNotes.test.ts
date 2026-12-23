import { describe, expect, it } from "vitest";
import { applyDocxBodyStyles, collectDocxBodyStyles } from "../docxBodyStyle";
import { parseDocxStyles } from "../docxStyleModel";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const documentXml =
  `${dec}<w:document ${wNs}><w:body>` +
  '<w:p><w:pPr><w:jc w:val="center"/></w:pPr>' +
  '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>正文</w:t></w:r>' +
  '<w:r><w:footnoteReference w:id="2"/></w:r>' +
  '<w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>末尾</w:t></w:r>' +
  "</w:p>" +
  '<w:p><w:r><w:rPr><w:color w:val="333333"/></w:rPr><w:t>尾注前</w:t></w:r>' +
  '<w:r><w:endnoteReference w:id="1"/></w:r></w:p>' +
  "</w:body></w:document>";

const footnotesXml =
  `${dec}<w:footnotes ${wNs}>` +
  '<w:footnote w:id="2"><w:p><w:r><w:rPr><w:sz w:val="18"/><w:color w:val="555555"/></w:rPr>' +
  "<w:t>脚注内容</w:t></w:r></w:p></w:footnote>" +
  "</w:footnotes>";

const endnotesXml =
  `${dec}<w:endnotes ${wNs}>` +
  '<w:endnote w:id="1"><w:p><w:r><w:rPr><w:i/></w:rPr>' +
  "<w:t>尾注内容</w:t></w:r></w:p></w:endnote>" +
  "</w:endnotes>";

describe("docxNotes 脚注/尾注引用与内容样式", () => {
  it("引用标记不参与正文文本对齐，脚注/尾注内容追加同序段落样式", () => {
    const { paragraphs } = collectDocxBodyStyles(
      documentXml,
      parseDocxStyles(undefined),
      undefined,
      { footnotesXml, endnotesXml },
    );
    expect(paragraphs.map((p) => p.text)).toEqual([
      "正文末尾",
      "尾注前",
      "脚注内容",
      "尾注内容",
    ]);
    expect(paragraphs[0]?.css).toBe("text-align:center");
    expect(paragraphs[2]?.runs[0]?.css).toContain("font-size:12px");
    expect(paragraphs[2]?.runs[0]?.css).toContain("color:#555555");
    expect(paragraphs[3]?.runs[0]?.css).toContain("font-style:italic");
  });

  it("回填正文时跳过脚注/尾注/批注引用锚点并保持 run 样式对齐", () => {
    const { paragraphs } = collectDocxBodyStyles(
      documentXml,
      parseDocxStyles(undefined),
      undefined,
      { footnotesXml, endnotesXml },
    );
    const html =
      '<p>正文<sup><a href="#footnote-2" id="footnote-ref-2">[1]</a></sup>末尾</p>' +
      '<p>尾注前<a href="#endnote-1" id="endnote-ref-1">[2]</a></p>' +
      '<ol><li id="footnote-2"><p>脚注内容</p>' +
      '<p> <a href="#footnote-2-ref-1">↑</a></p></li></ol>' +
      '<ol><li id="endnote-1"><p>尾注内容</p></li></ol>';
    const out = applyDocxBodyStyles(html, paragraphs);
    expect(out).toContain(
      '<p style="text-align:center"><span style="color:#FF0000">正文</span>' +
        '<sup><a href="#footnote-2" id="footnote-ref-2">[1]</a></sup>' +
        '<span style="color:#0000FF">末尾</span></p>',
    );
    expect(out).toContain(
      '<span style="color:#333333">尾注前</span><a href="#endnote-1" id="endnote-ref-1">[2]</a>',
    );
    expect(out).toContain(
      '<span style="font-size:12px;color:#555555">脚注内容</span>',
    );
    expect(out).toContain(
      '<span style="font-style:italic">尾注内容</span>',
    );
  });
});
