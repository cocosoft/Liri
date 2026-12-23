import { describe, expect, it } from "vitest";
import { collectDocxBodyStyles, applyDocxBodyStyles } from "../docxBodyStyle";
import { applyDocxBodyTables } from "../docxTableStyle";
import { parseDocxStyles } from "../docxStyleModel";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const stylesXml =
  `${dec}<w:styles ${wNs}>` +
  '<w:style w:type="table" w:styleId="TableGrid"><w:tblPr>' +
  "<w:tblBorders>" +
  '<w:top w:val="single" w:sz="6" w:color="111111"/>' +
  '<w:left w:val="single" w:sz="6" w:color="222222"/>' +
  '<w:bottom w:val="single" w:sz="6" w:color="444444"/>' +
  '<w:right w:val="single" w:sz="6" w:color="333333"/>' +
  '<w:insideH w:val="single" w:sz="6" w:color="555555"/>' +
  '<w:insideV w:val="single" w:sz="6" w:color="666666"/>' +
  "</w:tblBorders><w:tblCellMar>" +
  '<w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/>' +
  "</w:tblCellMar></w:tblPr></w:style></w:styles>";

const documentXml =
  `${dec}<w:document ${wNs}><w:body><w:tbl><w:tblPr>` +
  '<w:tblStyle w:val="TableGrid"/><w:jc w:val="center"/>' +
  "</w:tblPr>" +
  '<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6000"/></w:tblGrid>' +
  '<w:tr><w:trPr><w:trHeight w:val="600"/></w:trPr>' +
  "<w:tc><w:tcPr><w:gridSpan w:val=\"2\"/><w:shd w:fill=\"D9E2F3\"/>"
  + '<w:vAlign w:val="center"/>' +
  '<w:tcBorders><w:bottom w:val="single" w:sz="6" w:color="112233"/></w:tcBorders>' +
  "</w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr>" +
  '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/>' +
  '<w:tcMar><w:left w:w="200" w:type="dxa"/></w:tcMar></w:tcPr>' +
  "<w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc>" +
  "<w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>" +
  "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>" +
  "<w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr>" +
  "</w:tbl><w:p><w:r><w:t>表后</w:t></w:r></w:p></w:body></w:document>";

describe("docxTableStyle 正文表格布局回填", () => {
  it("解析表格样式继承/列宽/对齐/行高/合并/单元格边距与底纹", () => {
    const styles = parseDocxStyles(stylesXml);
    const { tables, paragraphs } = collectDocxBodyStyles(documentXml, styles);
    expect(paragraphs.map((p) => p.text).filter(Boolean)).toEqual([
      "A",
      "B",
      "C",
      "D",
      "表后",
    ]);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.gridWidths).toEqual([200, 400]);
    expect(table.css).toContain("width:600px");
    expect(table.css).toContain("table-layout:fixed");
    expect(table.css).toContain("margin-left:auto");
    expect(table.css).toContain("margin-right:auto");
    expect(table.hasExplicitBorders).toBe(true);
    expect(table.insideH).toBe("1px solid #555555");
    expect(table.insideV).toBe("1px solid #666666");
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]?.heightPx).toBe(40);
    expect(table.rows[0]?.cells).toHaveLength(1);
    const firstCell = table.rows[0]!.cells[0]!;
    expect(firstCell.colSpan).toBe(2);
    expect(firstCell.colStart).toBe(0);
    expect(firstCell.colEnd).toBe(2);
    expect(firstCell.css).toContain("padding:0px 5.3px 0px 5.3px");
    expect(firstCell.css).toContain("background-color:#D9E2F3");
    expect(firstCell.css).toContain("vertical-align:middle");
    expect(firstCell.tcBorders.bottom).toBe("1px solid #112233");
    // 纵向合并：续行单元格被剔除并累加到起点 rowSpan
    expect(table.rows[1]?.cells).toHaveLength(2);
    expect(table.rows[1]?.cells[0]?.rowSpan).toBe(2);
    expect(table.rows[1]?.cells[0]?.css).toContain(
      "padding:0px 5.3px 0px 13.3px",
    );
    expect(table.rows[2]?.cells).toHaveLength(1);
  });

  it("把表格布局回填到 mammoth table DOM（列组/内外框线/单元格覆盖/行高）", () => {
    const styles = parseDocxStyles(stylesXml);
    const { paragraphs, tables } = collectDocxBodyStyles(documentXml, styles);
    const input =
      "<p>A</p><p>B</p><p>C</p><p>D</p>" +
      "<table><tbody>" +
      '<tr><td colspan="2">A</td></tr>' +
      '<tr><td rowspan="2">B</td><td>C</td></tr>' +
      "<tr><td>D</td></tr>" +
      "</tbody></table><p>表后</p>";
    const styled = applyDocxBodyStyles(input, paragraphs);
    const out = applyDocxBodyTables(styled, tables);
    expect(out).toContain(
      '<table style="width:600px;table-layout:fixed;margin-left:auto;margin-right:auto">',
    );
    expect(out).toContain(
      '<colgroup><col style="width:200px"><col style="width:400px"></colgroup>',
    );
    expect(out).toContain('<tr style="height:40px">');
    // 合并首格：外框线 + tcBorders 覆盖底边
    expect(out).toContain(
      "border-top:1px solid #111111;border-right:1px solid #333333;border-bottom:1px solid #112233;border-left:1px solid #222222",
    );
    // 第二行第一格（跨两行）：上内横线、下外底边、右内竖线
    expect(out).toContain(
      "border-top:1px solid #555555;border-right:1px solid #666666;border-bottom:1px solid #444444;border-left:1px solid #222222",
    );
    // 第二列非末行：上下均为内横线、右外框线
    expect(out).toContain(
      "border-top:1px solid #555555;border-right:1px solid #333333;border-bottom:1px solid #555555;border-left:1px solid #666666",
    );
    expect(out).toContain("padding:0px 5.3px 0px 5.3px");
    expect(out).toContain(
      "background-color:#D9E2F3",
    );
  });

  it("DOM 行列数与解析模型不一致时跳过该表格，不误改", () => {
    const styles = parseDocxStyles(stylesXml);
    const { tables } = collectDocxBodyStyles(documentXml, styles);
    const input = "<table><tbody><tr><td>只有一个格子</td></tr></tbody></table>";
    const out = applyDocxBodyTables(input, tables);
    expect(out).toBe(input);
  });
});
