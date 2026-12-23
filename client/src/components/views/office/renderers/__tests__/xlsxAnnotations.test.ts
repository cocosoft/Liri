import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { strFromU8, strToU8, zipSync } from "fflate";
import {
  extractXlsxSheetAnnotations,
  type XlsxSheetAnnotations,
} from "../xlsxAnnotations";
import { extractXlsxSheetStyles } from "../xlsxStyles";
import { buildSheetModel } from "../xlsxWorkbook";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function wrapZip(files: Record<string, Uint8Array>): ArrayBuffer {
  const zipped = zipSync(files);
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

function makeAnnotatedZip(): ArrayBuffer {
  return wrapZip({
    "xl/workbook.xml": strToU8(
      `${dec}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets>' +
        '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">\'数据\'!$A$1:$C$3</definedName></definedNames>' +
        "</workbook>",
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `${dec}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        "</Relationships>",
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      `${dec}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        '<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>' +
        '<cols><col min="2" max="3" outlineLevel="1"/></cols>' +
        '<sheetData><row r="1" ht="43.8" customHeight="1"/><row r="2" outlineLevel="1" ht="50"><c r="A2"><v>1</v></c></row></sheetData>' +
        '<pageSetup orientation="landscape" paperSize="9" scale="80"/>' +
        "<hyperlinks>" +
        '<hyperlink ref="A1" r:id="rIdH" tooltip="官网"/>' +
        '<hyperlink ref="B2" location="其他!A1"/>' +
        "</hyperlinks>" +
        '<autoFilter ref="A1:C3">' +
        '<filterColumn colId="1"><filters><filter val="20"/><filter val="30"/></filters></filterColumn>' +
        '<filterColumn colId="2"><customFilters><customFilter operator="greaterThan" val="5"/></customFilters></filterColumn>' +
        "</autoFilter></worksheet>",
    ),
    "xl/worksheets/_rels/sheet1.xml.rels": strToU8(
      `${dec}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rIdH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/" TargetMode="External"/>' +
        '<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>' +
        "</Relationships>",
    ),
    "xl/comments1.xml": strToU8(
      `${dec}<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        "<authors><author>张三</author></authors>" +
        '<commentList><comment ref="C1" authorId="0"><text><r><t>注意：</t></r><r><t>单位换算</t></r></text></comment>' +
        '<comment ref="A3" authorId="0"><text><t>空白批注</t></text></comment>' +
        "</commentList></comments>",
    ),
  });
}

describe("xlsxAnnotations 批注/超链接/网格线/文本方向", () => {
  it("解析批注（含多段文本与作者）、超链接（外部/内部）与网格线开关", () => {
    const annotations = extractXlsxSheetAnnotations(makeAnnotatedZip());
    const sheet = annotations.get("数据");
    expect(sheet?.showGridLines).toBe(false);
    expect(sheet?.hyperlinks.get("A1")).toEqual({
      href: "https://example.com/",
      tooltip: "官网",
    });
    expect(sheet?.hyperlinks.get("B2")).toEqual({ location: "其他!A1" });
    expect(sheet?.comments.get("C1")).toEqual({
      text: "注意：单位换算",
      author: "张三",
    });
    expect(sheet?.comments.get("A3")?.text).toBe("空白批注");
    expect(sheet?.autoFilter).toEqual({
      ref: "A1:C3",
      columns: [
        { colId: 1, values: ["20", "30"] },
        {
          colId: 2,
          conditions: [{ operator: "greaterThan", value: "5" }],
        },
      ],
    });
    expect(sheet?.customRowHeights.has(0)).toBe(true);
    expect(sheet?.customRowHeights.has(1)).toBe(false);
    expect(sheet?.outline?.rows.get(1)).toBe(1);
    expect(sheet?.outline?.cols.get(1)).toBe(1);
    expect(sheet?.outline?.cols.get(2)).toBe(1);
    expect(sheet?.printSetup).toEqual({
      printArea: "A1:C3",
      orientation: "landscape",
      paperSize: 9,
      scale: 80,
    });
  });

  it("批注/超链接/网格线写入表格模型（含空白批注单元格）", () => {
    const annotations = extractXlsxSheetAnnotations(makeAnnotatedZip()).get(
      "数据",
    ) as XlsxSheetAnnotations;
    const ws = XLSX.utils.aoa_to_sheet([
      ["官网", "", ""],
      ["", "内部链接", ""],
      ["", "", ""],
    ]);
    ws["C1"] = { t: "s", v: 0 };
    const model = buildSheetModel("数据", ws, undefined, undefined, undefined, annotations);
    expect(model.showGridLines).toBe(false);
    expect(model.cells["0:0"]?.hyperlink).toEqual({
      href: "https://example.com/",
      tooltip: "官网",
    });
    expect(model.cells["1:1"]?.hyperlink).toEqual({ location: "其他!A1" });
    expect(model.cells["0:2"]?.comment).toBe("张三: 注意：单位换算");
    expect(model.cells["2:0"]?.comment).toBe("张三: 空白批注");
    expect(model.cells["2:0"]?.text).toBe("");
    expect(model.autoFilter).toEqual({
      ref: "A1:C3",
      columns: [
        { colId: 1, values: ["20", "30"] },
        {
          colId: 2,
          conditions: [{ operator: "greaterThan", value: "5" }],
        },
      ],
    });
    expect(model.rowOutlineLevels).toEqual([0, 1, 0]);
    expect(model.colOutlineLevels).toEqual([0, 1, 1]);
    expect(model.printSetup).toMatchObject({
      printArea: "A1:C3",
      orientation: "landscape",
      paperSize: 9,
      scale: 80,
    });
  });

  it("解析单元格对齐的文本旋转角度与缩进", () => {
    const zip = wrapZip({
      "xl/workbook.xml": strToU8(
        `${dec}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="样式" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `${dec}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          "</Relationships>",
      ),
      "xl/styles.xml": strToU8(
        `${dec}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
          '<fonts count="1"><font/></fonts><borders count="1"><border/></borders>' +
          '<fills count="2"><fill/></fills><cellXfs count="2">' +
          "<xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/>" +
          '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"><alignment horizontal="left" vertical="center" textRotation="45" indent="2"/></xf>' +
          "</cellXfs></styleSheet>",
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `${dec}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
          '<dimension ref="A1"/><sheetData><row r="1"><c r="A1" s="1"><v>1</v></c></row></sheetData></worksheet>',
      ),
    });
    const styles = extractXlsxSheetStyles(zip).get("样式");
    expect(styles?.cells.get("A1")).toMatchObject({
      textRotation: 45,
      indent: 2,
      align: "left",
      verticalAlign: "middle",
    });
  });
});
