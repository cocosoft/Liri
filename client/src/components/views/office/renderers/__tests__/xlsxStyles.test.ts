import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  extractXlsxCellStyles,
  extractXlsxSheetStyles,
  resolveXlsxNumFmtColor,
} from "../xlsxStyles";

function buildThemedXlsx(): ArrayBuffer {
  const styles =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/></font>' +
    '<font><b/><sz val="11"/><color theme="4" tint="0.4"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor theme="5" tint="-0.25"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left style="thin"><color indexed="10"/></left></border></borders>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1"/></cellXfs>' +
    "</styleSheet>";
  const theme =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    "<a:themeElements><a:clrScheme name='x'>" +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="4472C4"/></a:accent1>' +
    '<a:accent2><a:srgbClr val="ED7D31"/></a:accent2>' +
    '<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>' +
    '<a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
    '<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>' +
    '<a:accent6><a:srgbClr val="70AD47"/></a:accent6>' +
    '<a:hlink><a:srgbClr val="0563C1"/></a:hlink>' +
    '<a:folHlink><a:srgbClr val="954F72"/></a:folHlink>' +
    "</a:clrScheme></a:themeElements></a:theme>";
  const zipped = zipSync({
    "xl/workbook.xml": strToU8(
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        "</Relationships>",
    ),
    "xl/styles.xml": strToU8(styles),
    "xl/theme/theme1.xml": strToU8(theme),
    "xl/worksheets/sheet1.xml": strToU8(
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData><row r="1"><c r="A1" s="1"><v>1</v></c></row></sheetData></worksheet>',
    ),
  });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("xlsxStyles 主题色与填充", () => {
  it("解析 theme + tint 字体色、主题填充色与 indexed 边框色", () => {
    const styles = extractXlsxCellStyles(buildThemedXlsx());
    const style = styles.get("S")?.get("A1");
    expect(style?.bold).toBe(true);
    expect(style?.color).toBe("#8FAADC");
    expect(style?.fill).toBe("#B25E25");
    expect(style?.border?.left).toBe("1px solid #FF0000");
  });

  it("单元格未显式指定样式时按列/行默认样式继承，显式 s=0 不回退继承", () => {
    const styles =
      "<styleSheet>" +
      '<fonts count="2"><font><sz val="11"/></font><font><b/><color rgb="FFFF0000"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF00FF00"/></patternFill></fill></fills>' +
      '<borders count="1"><border/></borders>' +
      '<cellXfs count="4">' +
      '<xf fontId="0" fillId="0" borderId="0"/>' +
      '<xf fontId="1" fillId="0" borderId="0"/>' +
      '<xf fontId="0" fillId="1" borderId="0"/>' +
      '<xf fontId="1" fillId="1" borderId="0"/>' +
      "</cellXfs></styleSheet>";
    const zip = zipSync({
      "xl/workbook.xml": strToU8(
        '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      "xl/styles.xml": strToU8(styles),
      "xl/worksheets/sheet1.xml": strToU8(
        "<worksheet><cols><col min=\"1\" max=\"2\" style=\"1\"/></cols><sheetData>" +
          '<row r="1"><c r="A1"/><c r="B1" s="3"/><c r="C1" s="0"/></row>' +
          '<row r="2" s="2" customFormat="1"><c r="A2"/><c r="D2" s="3"/></row>' +
          "</sheetData></worksheet>",
      ),
    });
    const bytes = zip.buffer.slice(
      zip.byteOffset,
      zip.byteOffset + zip.byteLength,
    ) as ArrayBuffer;
    const ctx = extractXlsxSheetStyles(bytes).get("S")!;
    // A1 继承列默认样式（粗体红字）；B1 显式样式覆盖；C1 显式 s=0 不回退列样式
    expect(ctx.cells.get("A1")).toMatchObject({ bold: true, color: "#FF0000" });
    expect(ctx.cells.get("B1")).toMatchObject({
      bold: true,
      fill: "#00FF00",
    });
    expect(ctx.cells.get("C1")).toBeUndefined();
    // A2 继承行默认样式（绿色填充）；D2 显式样式优先
    expect(ctx.cells.get("A2")).toMatchObject({ fill: "#00FF00" });
    expect(ctx.cells.get("D2")).toMatchObject({
      bold: true,
      fill: "#00FF00",
    });
    expect(ctx.colStyles.get(0)).toMatchObject({ bold: true });
    expect(ctx.colStyles.get(1)).toMatchObject({ bold: true });
    expect(ctx.rowStyles.get(1)).toMatchObject({ fill: "#00FF00" });
    // 兼容旧接口：仅返回单元格映射
    expect(extractXlsxCellStyles(bytes).get("S")?.get("A1")).toMatchObject({
      bold: true,
    });
  });

  it("解析数字格式颜色段：命名颜色与 [ColorN] 按值正负取段", () => {
    // 两段：正数默认色、负数红色
    const redNeg = "#,##0.00;[Red]-#,##0.00";
    expect(resolveXlsxNumFmtColor(redNeg, -1234.5)).toBe("#FF0000");
    expect(resolveXlsxNumFmtColor(redNeg, 88.8)).toBeUndefined();
    // 三段：正/负/零分别取段
    const three = "[Blue]0.00;[Color10]0.00;[Green]0.00";
    expect(resolveXlsxNumFmtColor(three, 1)).toBe("#0000FF");
    expect(resolveXlsxNumFmtColor(three, -1)).toBe("#FF0000");
    expect(resolveXlsxNumFmtColor(three, 0)).toBe("#00FF00");
    // 引号内分号不拆段，且无颜色段返回 undefined
    expect(resolveXlsxNumFmtColor('"a;b"[Red]0.00', -1)).toBe("#FF0000");
    expect(resolveXlsxNumFmtColor("0.00", -1)).toBeUndefined();
  });

  it("样式上下文保留含颜色段的 numFmt 供构建模型时解析", () => {
    const styles =
      "<styleSheet>" +
      '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00;[Red]-#,##0.00"/></numFmts>' +
      '<fonts count="1"><font><sz val="11"/></font></fonts>' +
      '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
      '<borders count="1"><border/></borders>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>';
    const zip = zipSync({
      "xl/workbook.xml": strToU8(
        '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      "xl/styles.xml": strToU8(styles),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>-12</v></c></row></sheetData></worksheet>',
      ),
    });
    const bytes = zip.buffer.slice(
      zip.byteOffset,
      zip.byteOffset + zip.byteLength,
    ) as ArrayBuffer;
    const ctx = extractXlsxSheetStyles(bytes).get("S")!;
    expect(ctx.cells.get("A1")?.numFmt).toBe("#,##0.00;[Red]-#,##0.00");
  });
});
