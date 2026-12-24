import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { strToU8, zipSync } from "fflate";
import {
  computeXlsxConditionalFormats,
  extractXlsxConditionalFormats,
} from "../xlsxConditionalFormat";
import { buildSheetModel } from "../xlsxWorkbook";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

const stylesXml =
  `${dec}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  '<dxfs count="2">' +
  '<dxf><font><b/><color rgb="FF9C0006"/></font>' +
  '<fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>' +
  '<dxf><font><color rgb="FF006100"/></font>' +
  '<fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>' +
  "</dxfs></styleSheet>";

const sheetXml =
  `${dec}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/>` +
  '<conditionalFormatting sqref="B2:B5"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>100</formula></cfRule></conditionalFormatting>' +
  '<conditionalFormatting sqref="A2:A5"><cfRule type="expression" dxfId="1" priority="2"><formula>$B2&gt;50</formula></cfRule></conditionalFormatting>' +
  '<conditionalFormatting sqref="C2:C5"><cfRule type="containsText" dxfId="0" priority="3" operator="containsText" text="完成"/></conditionalFormatting>' +
  '<conditionalFormatting sqref="D2:D4"><cfRule type="duplicateValues" dxfId="0" priority="4"/></conditionalFormatting>' +
  '<conditionalFormatting sqref="E2:E4"><cfRule type="uniqueValues" dxfId="1" priority="5"/></conditionalFormatting>' +
  '<conditionalFormatting sqref="F2:F4"><cfRule type="top10" dxfId="0" priority="6" rank="1" bottom="0"/></conditionalFormatting>' +
  '<conditionalFormatting sqref="G2:G4"><cfRule type="aboveAverage" dxfId="1" priority="7"/></conditionalFormatting>' +
  '<conditionalFormatting sqref="H2:H4"><cfRule type="colorScale" priority="8"><colorScale>' +
  '<cfvo type="min"/><cfvo type="max"/><color rgb="FFF8696B"/><color rgb="FF63BE7B"/>' +
  "</colorScale></cfRule></conditionalFormatting>" +
  '<conditionalFormatting sqref="I2:I4"><cfRule type="dataBar" priority="9"><dataBar>' +
  '<cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar></cfRule></conditionalFormatting>' +
  '<conditionalFormatting sqref="J2:J4"><cfRule type="iconSet" priority="10"><iconSet iconSet="3Arrows">' +
  '<cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/>' +
  "</iconSet></cfRule></conditionalFormatting></worksheet>";

function makeConditionalWorkbook(): ArrayBuffer {
  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(
      `${dec}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `${dec}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        "</Relationships>",
    ),
    "xl/styles.xml": strToU8(stylesXml),
    "xl/worksheets/sheet1.xml": strToU8(sheetXml),
  };
  const zipped = zipSync(files);
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

function sheetData(): Map<string, { text: string; value?: number }> {
  const map = new Map<string, { text: string; value?: number }>();
  const set = (ref: string, text: string, value?: number) =>
    map.set(ref, { text, value });
  set("A2", "命中");
  set("A3", "未命中");
  set("A4", "命中2");
  set("A5", "命中3");
  set("B2", "150", 150);
  set("B3", "50", 50);
  set("B4", "200", 200);
  set("B5", "80", 80);
  set("C2", "已完成");
  set("C3", "进行中");
  set("D2", "x");
  set("D3", "x");
  set("D4", "y");
  set("E2", "x");
  set("E3", "x");
  set("E4", "y");
  set("F2", "10", 10);
  set("F3", "30", 30);
  set("F4", "20", 20);
  set("G2", "1", 1);
  set("G3", "2", 2);
  set("G4", "9", 9);
  set("H2", "0", 0);
  set("H3", "50", 50);
  set("H4", "100", 100);
  set("I2", "0", 0);
  set("I3", "50", 50);
  set("I4", "100", 100);
  set("J2", "0", 0);
  set("J3", "50", 50);
  set("J4", "100", 100);
  return map;
}

describe("xlsxConditionalFormat 条件格式解析与求值", () => {
  it("提取各工作表条件格式规则（dxf/公式/色阶/数据条/图标集）", () => {
    const formats = extractXlsxConditionalFormats(makeConditionalWorkbook());
    const blocks = formats.get("数据");
    expect(blocks).toHaveLength(10);
    const cellIs = blocks?.[0]?.rules[0];
    expect(cellIs).toMatchObject({
      type: "cellIs",
      operator: "greaterThan",
      priority: 1,
      formulas: ["100"],
      dxf: { bold: true, color: "#9C0006", fill: "#FFC7CE" },
    });
    const expression = blocks?.[1]?.rules[0];
    expect(expression?.formulas).toEqual(["$B2>50"]);
    expect(expression?.dxf).toEqual({ color: "#006100", fill: "#C6EFCE" });
    expect(blocks?.[2]?.rules[0]).toMatchObject({
      type: "containsText",
      text: "完成",
    });
    expect(blocks?.[4]?.rules[0]).toMatchObject({
      type: "uniqueValues",
      priority: 5,
    });
    expect(blocks?.[7]?.rules[0]?.colorScale).toEqual({
      cfvo: [{ type: "min" }, { type: "max" }],
      colors: ["#F8696B", "#63BE7B"],
    });
    expect(blocks?.[8]?.rules[0]?.dataBar).toEqual({
      cfvo: [{ type: "min" }, { type: "max" }],
      color: "#638EC6",
      showValue: true,
    });
    expect(blocks?.[9]?.rules[0]?.iconSet).toMatchObject({
      iconSet: "3Arrows",
    });
  });

  it("求值常见规则：cellIs/表达式/文本/重复/唯一/前10/平均值/色阶/数据条/图标集", () => {
    const formats = extractXlsxConditionalFormats(makeConditionalWorkbook());
    const blocks = formats.get("数据")!;
    const data = sheetData();
    const results = computeXlsxConditionalFormats(
      blocks,
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c }))?.text ?? "",
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c }))?.value,
      { startRow: 0, startCol: 0, rowCount: 5, colCount: 10 },
    );
    const at = (ref: string) => {
      const pos = XLSX.utils.decode_cell(ref);
      return results.get(`${pos.r}:${pos.c}`);
    };
    expect(at("B2")).toEqual({
      fill: "#FFC7CE",
      color: "#9C0006",
      bold: true,
    });
    expect(at("B3")).toBeUndefined();
    expect(at("B4")).toMatchObject({ fill: "#FFC7CE", bold: true });
    // 表达式按范围左上角为锚点做相对引用（$B2）
    expect(at("A2")).toEqual({ fill: "#C6EFCE", color: "#006100" });
    expect(at("A3")).toBeUndefined();
    expect(at("A4")).toEqual({ fill: "#C6EFCE", color: "#006100" });
    expect(at("A5")).toEqual({ fill: "#C6EFCE", color: "#006100" });
    // 文本包含/重复/唯一
    expect(at("C2")).toMatchObject({ fill: "#FFC7CE" });
    expect(at("C3")).toBeUndefined();
    expect(at("D2")).toMatchObject({ fill: "#FFC7CE" });
    expect(at("D3")).toMatchObject({ fill: "#FFC7CE" });
    expect(at("D4")).toBeUndefined();
    expect(at("E4")).toMatchObject({ fill: "#C6EFCE" });
    // top10 / aboveAverage
    expect(at("F3")).toMatchObject({ fill: "#FFC7CE" });
    expect(at("F2")).toBeUndefined();
    expect(at("G4")).toMatchObject({ fill: "#C6EFCE" });
    expect(at("G2")).toBeUndefined();
    // 色阶（min/max 插值）
    expect(at("H2")?.fill).toBe("#F8696B");
    expect(at("H4")?.fill).toBe("#63BE7B");
    expect(at("H3")?.fill).toBe("#AE9473");
    // 数据条
    expect(at("I3")?.dataBar).toEqual({ ratio: 0.5, color: "#638EC6" });
    // 图标集
    expect(at("J2")?.icon).toBe("▼");
    expect(at("J3")?.icon).toBe("▶");
    expect(at("J4")?.icon).toBe("▲");
  });

  it("红绿灯图标集按阈值升序映射符号（高值实心、低值空心）", () => {
    const blocks = [
      {
        sqref: "A1:A3",
        rules: [
          {
            type: "iconSet",
            priority: 1,
            formulas: [],
            iconSet: {
              iconSet: "3TrafficLights1",
              showValue: true,
              cfvo: [
                { type: "percent", value: "0" },
                { type: "percent", value: "33" },
                { type: "percent", value: "67" },
              ],
            },
          },
        ],
      },
    ];
    const data = new Map<string, number>([
      ["A1", 0],
      ["A2", 50],
      ["A3", 100],
    ]);
    const results = computeXlsxConditionalFormats(
      blocks,
      (r, c) => String(data.get(XLSX.utils.encode_cell({ r, c })) ?? ""),
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c })),
      { startRow: 0, startCol: 0, rowCount: 3, colCount: 1 },
    );
    expect(results.get("0:0")?.icon).toBe("○");
    expect(results.get("1:0")?.icon).toBe("◐");
    expect(results.get("2:0")?.icon).toBe("●");
  });

  it("三色色阶按 cfvo 阈值（非等距）插值", () => {
    const blocks = [
      {
        sqref: "A1:A4",
        rules: [
          {
            type: "colorScale",
            priority: 1,
            formulas: [],
            colorScale: {
              cfvo: [
                { type: "min" },
                { type: "percent", value: "75" },
                { type: "max" },
              ],
              colors: ["#FF0000", "#FFFF00", "#00FF00"],
            },
          },
        ],
      },
    ];
    const data = new Map<string, number>([
      ["A1", 0],
      ["A2", 50],
      ["A3", 75],
      ["A4", 100],
    ]);
    const results = computeXlsxConditionalFormats(
      blocks,
      (r, c) => String(data.get(XLSX.utils.encode_cell({ r, c })) ?? ""),
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c })),
      { startRow: 0, startCol: 0, rowCount: 4, colCount: 1 },
    );
    expect(results.get("0:0")?.fill).toBe("#FF0000");
    // 50 位于 min(0) 与中值阈值(75) 之间的 2/3 处
    expect(results.get("1:0")?.fill).toBe("#FFAA00");
    expect(results.get("2:0")?.fill).toBe("#FFFF00");
    expect(results.get("3:0")?.fill).toBe("#00FF00");
  });

  it("数据条在正负混合区间以 0 为轴区分左右延伸", () => {
    const blocks = [
      {
        sqref: "A1:A3",
        rules: [
          {
            type: "dataBar",
            priority: 1,
            formulas: [],
            dataBar: {
              cfvo: [{ type: "min" }, { type: "max" }],
              color: "#638EC6",
              showValue: true,
            },
          },
        ],
      },
    ];
    const data = new Map<string, number>([
      ["A1", -10],
      ["A2", 0],
      ["A3", 20],
    ]);
    const results = computeXlsxConditionalFormats(
      blocks,
      (r, c) => String(data.get(XLSX.utils.encode_cell({ r, c })) ?? ""),
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c })),
      { startRow: 0, startCol: 0, rowCount: 3, colCount: 1 },
    );
    const neg = results.get("0:0")?.dataBar;
    const zero = results.get("1:0")?.dataBar;
    const pos = results.get("2:0")?.dataBar;
    expect(neg?.startRatio).toBeCloseTo(0);
    expect(neg?.ratio).toBeCloseTo(1 / 3);
    expect(zero?.startRatio).toBeCloseTo(1 / 3);
    expect(zero?.ratio).toBe(0);
    expect(pos?.startRatio).toBeCloseTo(1 / 3);
    expect(pos?.ratio).toBeCloseTo(2 / 3);
  });

  it("数据条在全负值区间自右侧 0 轴向左延伸（最负值最长）", () => {
    const blocks = [
      {
        sqref: "A1:A3",
        rules: [
          {
            type: "dataBar",
            priority: 1,
            formulas: [],
            dataBar: {
              cfvo: [{ type: "min" }, { type: "max" }],
              color: "#638EC6",
              showValue: true,
            },
          },
        ],
      },
    ];
    const data = new Map<string, number>([
      ["A1", -100],
      ["A2", -50],
      ["A3", -10],
    ]);
    const results = computeXlsxConditionalFormats(
      blocks,
      (r, c) => String(data.get(XLSX.utils.encode_cell({ r, c })) ?? ""),
      (r, c) => data.get(XLSX.utils.encode_cell({ r, c })),
      { startRow: 0, startCol: 0, rowCount: 3, colCount: 1 },
    );
    const mostNeg = results.get("0:0")?.dataBar;
    const mid = results.get("1:0")?.dataBar;
    const leastNeg = results.get("2:0")?.dataBar;
    expect(mostNeg?.startRatio).toBeCloseTo(0);
    expect(mostNeg?.ratio).toBeCloseTo(1);
    expect(mid?.startRatio).toBeCloseTo(50 / 90);
    expect(mid?.ratio).toBeCloseTo(40 / 90);
    expect(leastNeg?.startRatio).toBeCloseTo(1);
    expect(leastNeg?.ratio).toBe(0);
  });

  it("条件格式覆盖样式写入表格模型（含空白条件单元格）", () => {
    const formats = extractXlsxConditionalFormats(makeConditionalWorkbook());
    const blocks = formats.get("数据")!;
    const ws = XLSX.utils.aoa_to_sheet([
      ["", "", "", "", "", "", "", "", "", ""],
      ["命中", 150, "已完成", "x", "x", 10, 1, 0, 0, 0],
      ["未命中", 50, "进行中", "x", "x", 30, 2, 50, 50, 50],
      ["命中2", 200, "", "y", "y", 20, 9, 100, 100, 100],
      ["命中3", 80, "", "", "", "", "", "", "", ""],
    ]);
    const model = buildSheetModel("数据", ws, undefined, undefined, blocks);
    expect(model.cells["1:1"]).toMatchObject({
      text: "150",
      fill: "#FFC7CE",
      color: "#9C0006",
      bold: true,
    });
    expect(model.cells["2:1"]).not.toHaveProperty("fill");
    expect(model.cells["1:0"]).toMatchObject({
      fill: "#C6EFCE",
      color: "#006100",
    });
    expect(model.cells["2:8"]).toMatchObject({
      dataBar: { ratio: 0.5, color: "#638EC6" },
    });
    expect(model.cells["3:9"]).toMatchObject({ icon: "▲" });
    // 空白但命中条件格式填充（如 C4 空白单元格被 text 规则排除；用 H 色阶空白不产生）
    expect(model.cells["1:7"]?.fill).toBe("#F8696B");
  });
});
