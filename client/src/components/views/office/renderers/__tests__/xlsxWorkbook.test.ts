// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { strToU8, zipSync } from "fflate";
import {
  assertXlsxCellLimit,
  buildSheetModel,
  buildXlsxRangeHtml,
  columnLabel,
  computeSelectionStats,
  countXlsxWorkbookCells,
  detectXlsxUnsupportedFeatures,
  findXlsxMatches,
  findXlsxMatchesInOtherSheets,
  parseXlsxWorkbook,
  parseXlsxWorkbookBundle,
  stepVisibleIndex,
  XLSX_MAX_CELLS,
  XLSX_MAX_COLS,
  XLSX_MAX_ROWS,
  XlsxParseError,
} from "../xlsxWorkbook";
import type { XlsxBorderSides, XlsxCellStyle } from "../xlsxStyles";

describe("xlsxWorkbook 表格模型", () => {
  it("列标与合并单元格/公式/列宽行高转换", () => {
    expect(columnLabel(0)).toBe("A");
    expect(columnLabel(25)).toBe("Z");
    expect(columnLabel(26)).toBe("AA");

    const ws = XLSX.utils.aoa_to_sheet([
      ["标题", ""],
      ["Name", "Score"],
      ["Alice", ""],
      [42, 7],
    ]);
    ws["B3"] = { t: "n", v: 3, f: "1+2" };
    ws["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];
    ws["!cols"] = [{ wch: 20 }, { wpx: 140 }];
    ws["!rows"] = [{ hpt: 30 }];

    const model = buildSheetModel("Sheet1", ws);
    expect(model.rowCount).toBe(4);
    expect(model.colCount).toBe(2);
    expect(model.cells["0:0"]).toMatchObject({
      text: "标题",
      colSpan: 2,
    });
    expect(model.covered).toContain("0:1");
    expect(model.cells["0:1"]).toBeUndefined();
    expect(model.cells["2:1"]).toMatchObject({
      text: "3",
      formula: "=1+2",
      numeric: true,
    });
    expect(model.cells["3:0"]).toMatchObject({ text: "42", numeric: true });
    expect(model.colWidths).toEqual([145, 140]);
    expect(model.rowHeights[0]).toBe(40);
    expect(model.truncatedRows).toBe(false);
    expect(model.truncatedCols).toBe(false);
  });

  it("列宽按 Excel 字符宽换算（width * 7 + 5），无 width 时保留 wpx，宽列不被 420px 截断", () => {
    const ws = XLSX.utils.aoa_to_sheet([["A", "B", "C"]]);
    ws["!cols"] = [{ width: 14 }, { wpx: 140 }, { width: 85.2 }];
    const model = buildSheetModel("Sheet1", ws);
    expect(model.colWidths).toEqual([103, 140, 601]);
  });

  it("区分自定义行高与自动行高，并应用 sheetFormatPr 默认行高/列宽", () => {
    const ws = XLSX.utils.aoa_to_sheet([["A", "B"], ["C", "D"]]);
    ws["!rows"] = [{ hpt: 30 }, {}];
    const model = buildSheetModel("Sheet1", ws, undefined, {
      defaultRowHeightPt: 18,
      defaultColWidthChars: 10,
    });
    expect(model.defaultRowHeight).toBe(24);
    expect(model.defaultColWidth).toBe(75);
    expect(model.customRowHeights).toEqual([true, false]);
    expect(model.rowHeights[0]).toBe(40);
    expect(model.rowHeights[1]).toBe(24);
    expect(model.colWidths).toEqual([75, 75]);
  });

  it("数字格式 [Red] 颜色段按负数着色且不把 numFmt 写入单元格模型", () => {
    const ws = XLSX.utils.aoa_to_sheet([[-1234.5], [88.8]]);
    const fmt = "#,##0.00;[Red]-#,##0.00";
    const styles = new Map<string, XlsxCellStyle>([
      ["A1", { numFmt: fmt }],
      ["A2", { numFmt: fmt }],
    ]);
    const model = buildSheetModel("格式", ws, styles);
    expect(model.cells["0:0"]).toMatchObject({
      text: "-1234.5",
      color: "#FF0000",
    });
    expect(model.cells["0:0"]).not.toHaveProperty("numFmt");
    expect(model.cells["1:0"]?.color).toBeUndefined();
  });

  it("行高以 hpt（磅）换算像素，忽略与 hpt 相等的 SheetJS hpx", () => {
    const ws = XLSX.utils.aoa_to_sheet([["A"], ["B"], ["C"]]);
    ws["!rows"] = [
      { hpt: 30, hpx: 30 },
      { hpx: 50 },
      { hpt: 409.5, hpx: 409.5 },
    ];
    const model = buildSheetModel("Sheet1", ws);
    expect(model.rowHeights).toEqual([40, 50, 546]);
    expect(model.customRowHeights).toEqual([true, true, true]);
  });

  it("仅 customHeight 标记的行视为自定义行高（有 ht 的自动行高仍可按内容撑开）", () => {
    const ws = XLSX.utils.aoa_to_sheet([["A"], ["B"], ["C"]]);
    ws["!rows"] = [{ hpt: 30 }, { hpt: 50 }, {}];
    const model = buildSheetModel("Sheet1", ws, undefined, undefined, undefined, {
      comments: new Map(),
      hyperlinks: new Map(),
      customRowHeights: new Set([0, 2]),
    });
    expect(model.rowHeights).toEqual([40, 67, 25]);
    expect(model.customRowHeights).toEqual([true, false, false]);
  });

  it("合并单元格补齐外框边框（底边/右边来自边缘单元格），不修改共享样式对象", () => {
    const a1Border: XlsxBorderSides = {
      top: "1px solid #111111",
      left: "1px solid #111111",
    };
    const ws: XLSX.WorkSheet = {
      A1: { t: "s", v: "合并" },
      "!ref": "A1:B2",
      "!merges": [{ s: { r: 0, c: 0 }, e: { r: 1, c: 1 } }],
    };
    const styles = new Map<string, XlsxCellStyle>([
      ["A1", { border: a1Border }],
      [
        "B1",
        { border: { top: "1px solid #222222", right: "1px solid #222222" } },
      ],
      [
        "A2",
        { border: { bottom: "1px solid #333333", left: "1px solid #111111" } },
      ],
      [
        "B2",
        { border: { bottom: "1px solid #333333", right: "1px solid #333333" } },
      ],
    ]);
    const model = buildSheetModel("Sheet1", ws, styles);
    expect(model.cells["0:0"]?.border).toEqual({
      top: "1px solid #111111",
      left: "1px solid #111111",
      right: "1px solid #222222",
      bottom: "1px solid #333333",
    });
    expect(a1Border).toEqual({
      top: "1px solid #111111",
      left: "1px solid #111111",
    });
  });

  it("超过行列上限时截断并标记 truncated（安全上限内不再按 300×60 截断）", () => {
    const oldLimit: XLSX.WorkSheet = { A1: { t: "s", v: "x" } };
    oldLimit["!ref"] = `A1:BI${Math.min(400, XLSX_MAX_ROWS)}`;
    const oldModel = buildSheetModel("Old", oldLimit);
    expect(oldModel.rowCount).toBe(Math.min(400, XLSX_MAX_ROWS));
    expect(oldModel.colCount).toBe(Math.min(61, XLSX_MAX_COLS));
    expect(oldModel.truncatedRows).toBe(false);
    expect(oldModel.truncatedCols).toBe(false);

    const tall: XLSX.WorkSheet = { A1: { t: "s", v: "x" } };
    tall["!ref"] = `A1:A${XLSX_MAX_ROWS + 1}`;
    const tallModel = buildSheetModel("Tall", tall);
    expect(tallModel.rowCount).toBe(XLSX_MAX_ROWS);
    expect(tallModel.truncatedRows).toBe(true);
    expect(tallModel.truncatedCols).toBe(false);

    const wide: XLSX.WorkSheet = { A1: { t: "s", v: "x" } };
    wide["!ref"] = `A1:${columnLabel(XLSX_MAX_COLS)}1`;
    const wideModel = buildSheetModel("Wide", wide);
    expect(wideModel.colCount).toBe(XLSX_MAX_COLS);
    expect(wideModel.truncatedCols).toBe(true);
    expect(wideModel.truncatedRows).toBe(false);
  });

  it("空表返回 0 行模型；parseXlsxWorkbook 解析多 sheet", () => {
    expect(buildSheetModel("Empty", {}).rowCount).toBe(0);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["A", 1]]),
      "First",
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["B", 2]]),
      "Second",
    );
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const models = parseXlsxWorkbook(buf);
    expect(models.map((m) => m.name)).toEqual(["First", "Second"]);
    expect(models[1]?.cells["0:0"]?.text).toBe("B");
  });

  it("parseXlsxWorkbook 识别隐藏工作表（Hidden 1/2）", () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["可见"]]), "可见");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["隐藏"]]), "隐藏");
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["极隐藏"]]),
      "极隐藏",
    );
    wb.Workbook = {
      Sheets: [{ Hidden: 0 }, { Hidden: 1 }, { Hidden: 2 }],
    };
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const models = parseXlsxWorkbook(buf);
    expect(models.map((m) => [m.name, Boolean(m.hidden)])).toEqual([
      ["可见", false],
      ["隐藏", true],
      ["极隐藏", true],
    ]);
  });

  it("统计总单元格数并校验上限；bundle 同时返回不支持对象", () => {
    const fakeWorkbook = {
      SheetNames: ["A", "B"],
      Sheets: {
        A: { "!ref": "A1:B2" },
        B: { "!ref": "A1:ZZ1000" },
      },
    } as unknown as XLSX.WorkBook;
    expect(countXlsxWorkbookCells(fakeWorkbook)).toBe(4 + 702 * 1000);
    expect(() => assertXlsxCellLimit(fakeWorkbook)).toThrow(XlsxParseError);
    try {
      assertXlsxCellLimit(fakeWorkbook);
    } catch (err) {
      expect((err as XlsxParseError).kind).toBe("too-many-cells");
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[1, 2]]), "S");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const bundle = parseXlsxWorkbookBundle(buf);
    expect(bundle.sheets[0]?.cells["0:0"]?.text).toBe("1");
    expect(bundle.unsupported).toEqual({
      charts: false,
      images: false,
      shapes: false,
      conditionalFormatting: false,
    });
    expect(XLSX_MAX_CELLS).toBe(250_000);
  });

  it("computeSelectionStats 统计选区计数/求和/平均值", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["名称", "金额"],
      ["苹果", ""],
      ["香蕉", ""],
    ]);
    ws["B2"] = { t: "n", v: 12, f: "SUM(10,2)" };
    ws["B3"] = { t: "n", v: 7 };
    const model = buildSheetModel("Sheet1", ws);
    expect(
      computeSelectionStats(model, { r1: 0, c1: 0, r2: 2, c2: 1 }),
    ).toEqual({ count: 6, numericCount: 2, sum: 19, average: 9.5 });
    // 仅文本选区：无数值时不返回平均值
    expect(
      computeSelectionStats(model, { r1: 0, c1: 0, r2: 0, c2: 0 }),
    ).toEqual({ count: 1, numericCount: 0, sum: 0, average: null });
  });

  it("buildXlsxRangeHtml 生成转义后的 HTML 表格（含保存的公式结果）", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["<a&b>", "\"引号\""],
      ["", ""],
    ]);
    ws["B2"] = { t: "n", v: 12, f: "SUM(10,2)" } as XLSX.CellObject;
    const model = buildSheetModel("Sheet1", ws);
    const html = buildXlsxRangeHtml(model, { r1: 0, c1: 0, r2: 1, c2: 1 });
    expect(html).toBe(
      "<table><tr><td>&lt;a&amp;b&gt;</td><td>&quot;引号&quot;</td></tr><tr><td></td><td>12</td></tr></table>",
    );
  });

  it("findXlsxMatches 匹配展示文本与公式（大小写不敏感、行优先）", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["名称", "金额"],
      ["苹果", ""],
    ]);
    ws["B2"] = { t: "n", v: 12, f: "SUM(10,2)" };
    const model = buildSheetModel("Sheet1", ws);

    expect(findXlsxMatches(model, "苹果")).toEqual([{ r: 1, c: 0 }]);
    expect(findXlsxMatches(model, "sum(")).toEqual([{ r: 1, c: 1 }]);
    expect(findXlsxMatches(model, "金额")).toEqual([{ r: 0, c: 1 }]);
    expect(findXlsxMatches(model, "  ")).toEqual([]);
    expect(findXlsxMatches(model, "不存在")).toEqual([]);
  });

  it("findXlsxMatchesInOtherSheets 统计其他表命中数（排除当前表与空查询）", () => {
    const sheets = [
      buildSheetModel("First", XLSX.utils.aoa_to_sheet([["本地"]])),
      buildSheetModel(
        "Second",
        XLSX.utils.aoa_to_sheet([
          ["预算", "说明"],
          ["预算计划", "预算"],
        ]),
      ),
      buildSheetModel("Third", XLSX.utils.aoa_to_sheet([["其他"]])),
    ];
    expect(findXlsxMatchesInOtherSheets(sheets, 0, " 预算 ")).toEqual([
      { sheetIndex: 1, sheetName: "Second", count: 3 },
    ]);
    expect(findXlsxMatchesInOtherSheets(sheets, 1, "预算")).toEqual([]);
    expect(findXlsxMatchesInOtherSheets(sheets, 0, "   ")).toEqual([]);
    expect(findXlsxMatchesInOtherSheets(sheets, 0, "不存在")).toEqual([]);
  });

  it("parseXlsxWorkbook 读取真实文件的列宽/行高与隐藏行列（cellStyles）", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["A", 1],
      ["B", 2],
    ]);
    ws["!cols"] = [{ wch: 20, hidden: true }, { wch: 10 }];
    ws["!rows"] = [{ hpt: 30, hidden: true }, {}];
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const [model] = parseXlsxWorkbook(buf);
    expect(model?.hiddenCols).toEqual([true, false]);
    expect(model?.hiddenRows).toEqual([true, false]);
    expect(model?.colWidths[0]).toBe(150);
    expect(model?.rowHeights[0]).toBeGreaterThan(0);
  });

  it("空白但带样式的单元格保留边框/填充，并按行/列默认样式继承", () => {
    const ws = XLSX.utils.aoa_to_sheet([["A", ""]]);
    ws["!ref"] = "A1:B2";
    const fromMap = buildSheetModel(
      "Sheet1",
      ws,
      new Map([
        ["B1", { fill: "#B25E25", border: { bottom: "1px solid #000000" } }],
      ]),
    );
    expect(fromMap.cells["0:1"]).toMatchObject({
      text: "",
      fill: "#B25E25",
      border: { bottom: "1px solid #000000" },
    });
    expect(fromMap.cells["0:0"]).toMatchObject({ text: "A" });

    const fromContext = buildSheetModel("Sheet1", ws, {
      cells: new Map([["B2", { italic: true }]]),
      colStyles: new Map([[1, { align: "right" as const }]]),
      rowStyles: new Map([[1, { bold: true }]]),
    });
    expect(fromContext.cells["0:1"]).toMatchObject({ text: "", align: "right" });
    expect(fromContext.cells["1:0"]).toMatchObject({ text: "", bold: true });
    // 单元格显式样式优先于行/列默认样式，不叠加
    const b2 = fromContext.cells["1:1"];
    expect(b2).toMatchObject({ text: "", italic: true });
    expect(b2?.bold).toBeUndefined();
    expect(b2?.align).toBeUndefined();
  });

  it("统计无缓存结果的公式并读取纯色填充", () => {
    const ws: XLSX.WorkSheet = {
      A1: { t: "s", v: "标题", s: { patternType: "solid", fgColor: { rgb: "FFF2CC" } } } as XLSX.CellObject,
      B1: { f: "SUM(A2:A2)", t: "z" } as XLSX.CellObject,
      A2: { t: "n", v: 5 },
      B2: { t: "n", v: 5, f: "SUM(A2:A2)", s: { patternType: "none" } } as XLSX.CellObject,
      C1: { f: "UNKNOWNFN(A2)", t: "z" } as XLSX.CellObject,
      "!ref": "A1:C2",
    };
    const model = buildSheetModel("Sheet1", ws);
    expect(model.cells["0:0"]?.fill).toBe("#FFF2CC");
    expect(model.cells["1:1"]?.fill).toBeUndefined();
    expect(model.formulaWithoutResultCount).toBe(2);
  });

  it("解析 xlsx 时无缓存公式按常用函数子集求值并回填文本", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      [3, ""],
      [4, ""],
      ["", ""],
    ]);
    ws["B1"] = { f: "SUM(A1:A2)" } as XLSX.CellObject;
    ws["B2"] = { f: "AVERAGE(A1:A2)" } as XLSX.CellObject;
    ws["A3"] = { t: "s", v: "合计" };
    ws["B3"] = { f: "A1+A2", t: "z" } as XLSX.CellObject;
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const model = parseXlsxWorkbook(buf)[0]!;
    expect(model.cells["0:1"]).toMatchObject({ text: "7", numeric: true, value: 7 });
    expect(model.cells["1:1"]).toMatchObject({ text: "3.5", numeric: true });
    expect(model.cells["2:1"]).toMatchObject({ text: "7", numeric: true });
    expect(model.formulaWithoutResultCount).toBe(0);
  });

  it("保留隐藏行列标记；搜索与方向键跳过隐藏行列", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["A1", "B1", "C1"],
      ["A2", "B2", "C2"],
      ["A3", "B3", "C3"],
    ]);
    ws["!cols"] = [{}, { hidden: true }, {}];
    ws["!rows"] = [{}, { hidden: true }, {}];
    const model = buildSheetModel("Sheet1", ws);
    expect(model.hiddenCols).toEqual([false, true, false]);
    expect(model.hiddenRows).toEqual([false, true, false]);

    expect(findXlsxMatches(model, "A")).toEqual([
      { r: 0, c: 0 },
      { r: 2, c: 0 },
    ]);
    expect(findXlsxMatches(model, "B1")).toEqual([]);
    expect(findXlsxMatches(model, "A2")).toEqual([]);

    expect(stepVisibleIndex(0, 1, 4, [false, true, true, false])).toBe(3);
    expect(stepVisibleIndex(3, -1, 4, [false, true, true, false])).toBe(0);
    expect(stepVisibleIndex(0, -1, 4, [false, true, true, false])).toBe(0);
    expect(stepVisibleIndex(1, 1, 3, [false, false, true])).toBe(1);
    expect(stepVisibleIndex(0, 1, 3, undefined)).toBe(1);
  });
});

describe("detectXlsxUnsupportedFeatures 不支持对象提示", () => {
  const REL_NS =
    'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

  function buildDrawingWorkbookZip(options: {
    drawing: string;
    drawingRels: string;
    extras: Record<string, Uint8Array | string>;
    sheetXml?: string;
  }): Uint8Array {
    const files: Record<string, Uint8Array> = {
      "xl/workbook.xml": strToU8(
        '<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        `<Relationships ${REL_NS}>` +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          "</Relationships>",
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        options.sheetXml ?? "<worksheet><sheetData/></worksheet>",
      ),
      "xl/worksheets/_rels/sheet1.xml.rels": strToU8(
        `<Relationships ${REL_NS}>` +
          '<Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
          "</Relationships>",
      ),
      "xl/drawings/drawing1.xml": strToU8(options.drawing),
      "xl/drawings/_rels/drawing1.xml.rels": strToU8(options.drawingRels),
    };
    for (const [path, content] of Object.entries(options.extras)) {
      files[path] = typeof content === "string" ? strToU8(content) : content;
    }
    return zipSync(files);
  }

  const DRAWING_NS =
    'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';

  it("复杂图表 / 不支持图片格式 / 形状 / 条件格式计入提示", () => {
    const zip = buildDrawingWorkbookZip({
      sheetXml:
        '<worksheet><sheetData/><conditionalFormatting sqref="A1:B2"><cfRule type="timePeriod"/></conditionalFormatting></worksheet>',
      drawing:
        `<xdr:wsDr ${DRAWING_NS}><xdr:twoCellAnchor>` +
        "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
        "<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
        '<xdr:pic><xdr:blipFill><a:blip r:embed="rIdImg"/></xdr:blipFill></xdr:pic>' +
        '<xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
        "<xdr:sp><xdr:spPr><a:custGeom/></xdr:spPr></xdr:sp>" +
        "</xdr:twoCellAnchor></xdr:wsDr>",
      drawingRels:
        `<Relationships ${REL_NS}>` +
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/legacy.emf"/>' +
        '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        "</Relationships>",
      extras: {
        "xl/media/legacy.emf": new Uint8Array([1, 2, 3]),
        "xl/charts/chart1.xml": strToU8(
          "<chartSpace><chart><plotArea><radarChart/></plotArea></chart></chartSpace>",
        ),
      },
    });
    expect(detectXlsxUnsupportedFeatures(zip)).toEqual({
      charts: true,
      images: true,
      shapes: true,
      conditionalFormatting: true,
    });
  });

  it("支持的内嵌图片与常用图表不计入提示；普通工作簿与损坏文件全 false", () => {
    const supportedZip = buildDrawingWorkbookZip({
      drawing:
        `<xdr:wsDr ${DRAWING_NS}><xdr:twoCellAnchor>` +
        "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
        "<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
        '<xdr:pic><xdr:blipFill><a:blip r:embed="rIdImg"/></xdr:blipFill></xdr:pic>' +
        '<xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
        "</xdr:twoCellAnchor></xdr:wsDr>",
      drawingRels:
        `<Relationships ${REL_NS}>` +
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
        '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        "</Relationships>",
      extras: {
        "xl/media/image1.png": new Uint8Array([1, 2, 3]),
        "xl/charts/chart1.xml": strToU8(
          '<chartSpace><chart><plotArea><barChart><barDir val="col"/></barChart></plotArea></chart></chartSpace>',
        ),
      },
    });
    expect(detectXlsxUnsupportedFeatures(supportedZip)).toEqual({
      charts: false,
      images: false,
      shapes: false,
      conditionalFormatting: false,
    });

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["A", 1]]), "Sheet1");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    expect(detectXlsxUnsupportedFeatures(buf)).toEqual({
      charts: false,
      images: false,
      shapes: false,
      conditionalFormatting: false,
    });
    expect(
      detectXlsxUnsupportedFeatures(new Uint8Array([1, 2, 3, 4])),
    ).toEqual({
      charts: false,
      images: false,
      shapes: false,
      conditionalFormatting: false,
    });
  });

  it("常用条件格式规则与支持的预设形状不计入复杂提示", () => {
    const zip = buildDrawingWorkbookZip({
      sheetXml:
        "<worksheet><sheetData/>" +
        '<conditionalFormatting sqref="A1:B2">' +
        '<cfRule type="cellIs" priority="1" operator="greaterThan"><formula>10</formula></cfRule>' +
        '<cfRule type="expression" priority="2"><formula>$A1&gt;0</formula></cfRule>' +
        '<cfRule type="containsText" priority="3" text="完成"/>' +
        '<cfRule type="colorScale" priority="4"><colorScale><cfvo type="min"/><cfvo type="max"/><color rgb="FFF8696B"/><color rgb="FF63BE7B"/></colorScale></cfRule>' +
        '<cfRule type="dataBar" priority="5"><dataBar><cfvo type="min"/><cfvo type="max"/></dataBar></cfRule>' +
        '<cfRule type="iconSet" priority="6"><iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule>' +
        "</conditionalFormatting></worksheet>",
      drawing:
        `<xdr:wsDr ${DRAWING_NS}><xdr:twoCellAnchor>` +
        "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
        "<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
        "<xdr:sp><xdr:spPr><a:prstGeom prst=\"roundRect\"/></xdr:spPr></xdr:sp>" +
        "</xdr:twoCellAnchor></xdr:wsDr>",
      drawingRels: `<Relationships ${REL_NS}></Relationships>`,
      extras: {},
    });
    expect(detectXlsxUnsupportedFeatures(zip)).toEqual({
      charts: false,
      images: false,
      shapes: false,
      conditionalFormatting: false,
    });
  });
});
