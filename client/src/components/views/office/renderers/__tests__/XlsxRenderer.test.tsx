// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * XlsxRenderer 组件回归：sheet tab 切换、公式栏、单元格选中/复制、缓存命中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as XLSX from "xlsx";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const downloadMock = vi.hoisted(() => vi.fn());
const editDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock, editDoc: editDocMock },
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { XlsxRenderer } from "../XlsxRenderer";

function makeWorkbookBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["名称", "金额"],
    ["苹果", ""],
  ]);
  ws["B2"] = { t: "n", v: 12, f: "SUM(10,2)" };
  XLSX.utils.book_append_sheet(wb, ws, "汇总");
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["明细项"]]),
    "明细",
  );
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 含隐藏工作表的工作簿 */
function makeHiddenSheetBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["可见数据"]]),
    "可见",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["隐藏数据"]]),
    "隐藏",
  );
  wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 含无法求值公式的工作簿（预览需在公式栏给出告警） */
function makeMissingFormulaBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["值", "合计"],
    [3, ""],
  ]);
  ws["B2"] = { f: "UNKNOWNFN(A2:A2)" };
  XLSX.utils.book_append_sheet(wb, ws, "汇总");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 含可计算的无缓存公式工作簿（预览应回填计算结果而非告警） */
function makeComputedFormulaBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["值", "合计"],
    [3, ""],
    [4, ""],
  ]);
  ws["B2"] = { f: "SUM(A2:A3)" };
  ws["B3"] = { f: "IF(A2>1, A3*2, 0)" };
  XLSX.utils.book_append_sheet(wb, ws, "汇总");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 手工补丁 styles.xml 构造带纯色填充的 xlsx（SheetJS CE 写样式不支持填充） */
function makeFilledWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([["已填充"]]);
  XLSX.utils.book_append_sheet(wb, ws, "样式");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const styles = strFromU8(files["xl/styles.xml"]!)
    .replace('<fills count="2">', '<fills count="3">')
    .replace(
      "</fills>",
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill></fills>',
    )
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace(
      "</cellXfs>",
      '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/></cellXfs>',
    );
  files["xl/styles.xml"] = strToU8(styles);
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    /<c r="A1"/,
    '<c r="A1" s="1"',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁 styles.xml 构造带字体/边框/对齐的 xlsx */
function makeStyledWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["带样式"]]),
    "样式",
  );
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const styles = strFromU8(files["xl/styles.xml"]!)
    .replace('<fonts count="1">', '<fonts count="2">')
    .replace(
      "</fonts>",
      '<font><b/><i/><sz val="14"/><color rgb="FF112233"/><name val="Calibri"/></font></fonts>',
    )
    .replace('<borders count="1">', '<borders count="2">')
    .replace(
      "</borders>",
      '<border><left style="thin"><color rgb="FFFF0000"/></left><right style="thin"><color rgb="FF00FF00"/></right><top style="thin"><color rgb="FF0000FF"/></top><bottom style="double"><color rgb="FF000000"/></bottom><diagonal/></border></borders>',
    )
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace(
      "</cellXfs>",
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf></cellXfs>',
    );
  files["xl/styles.xml"] = strToU8(styles);
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    /<c r="A1"/,
    '<c r="A1" s="1"',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造「空白但有填充」的单元格（真实表格中大量存在） */
function makeEmptyStyledWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["有值", "占位"]]),
    "样式",
  );
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const styles = strFromU8(files["xl/styles.xml"]!)
    .replace('<fills count="2">', '<fills count="3">')
    .replace(
      "</fills>",
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill></fills>',
    )
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace(
      "</cellXfs>",
      '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/></cellXfs>',
    );
  files["xl/styles.xml"] = strToU8(styles);
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    /<c r="B1"[^>]*(?:\/>|>[\s\S]*?<\/c>)/,
    '<c r="B1" s="1"/>',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁 sheetViews 构造带冻结窗格的 xlsx（冻结首行首列） */
function makeFrozenWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ["A", "B"],
      ["C", "D"],
    ]),
    "冻结",
  );
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    /<sheetView\b([^>]*?)\/>/,
    '<sheetView$1><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView>',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造带超链接与关闭网格线的 xlsx */
function makeAnnotatedWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["官网", "跳转"]]),
    "数据",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["目标", "值"]]),
    "其他",
  );
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  let sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!);
  if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(sheet)) {
    sheet = sheet.replace(
      /<sheetViews>[\s\S]*?<\/sheetViews>/,
      '<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>',
    );
  } else {
    sheet = sheet.replace(
      /(<worksheet\b[^>]*>)/,
      '$1<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>',
    );
  }
  sheet = sheet.replace(
    "</worksheet>",
    '<hyperlinks><hyperlink ref="A1" r:id="rIdHl" tooltip="官网"/><hyperlink ref="B1" location="其他!A1" tooltip="内部跳转"/></hyperlinks></worksheet>',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  const relsPath = "xl/worksheets/_rels/sheet1.xml.rels";
  const relsHead =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
  const rels = files[relsPath]
    ? strFromU8(files[relsPath]!)
    : `${relsHead}</Relationships>`;
  files[relsPath] = strToU8(
    rels.replace(
      "</Relationships>",
      '<Relationship Id="rIdHl" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/" TargetMode="External"/></Relationships>',
    ),
  );
  return new Blob([zipSync(files)]);
}

/** 手工补丁 sharedStrings 构造含富文本 run 的 xlsx */
function makeRichTextWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["红字"]]), "富文本");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  files["xl/worksheets/sheet1.xml"] = strToU8(
    strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
      /<c r="A1"[^>]*>[\s\S]*?<\/c>/,
      '<c r="A1" t="s"><v>0</v></c>',
    ),
  );
  files["xl/sharedStrings.xml"] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">' +
      '<si><r><rPr><b/><color rgb="FFFF0000"/></rPr><t>红字</t></r><r><t>普通</t></r></si></sst>',
  );
  files["xl/_rels/workbook.xml.rels"] = strToU8(
    strFromU8(files["xl/_rels/workbook.xml.rels"]!).replace(
      "</Relationships>",
      '<Relationship Id="rIdShared" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
    ),
  );
  if (files["[Content_Types].xml"]) {
    files["[Content_Types].xml"] = strToU8(
      strFromU8(files["[Content_Types].xml"]!).replace(
        "</Types>",
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
      ),
    );
  }
  return new Blob([zipSync(files)]);
}

const MEDIA_REL_NS =
  'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const MEDIA_DRAWING_NS =
  'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';

/** 手工补丁构造带内嵌图片与图表的工作簿（复杂模式改用 EMF + 雷达图） */
function makeMediaWorkbookBlob(
  complex = false,
  withConnector = false,
  chartOutside = false,
): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["名称", "一月", "二月", "三月"],
    ["A", 10, 20, 30],
    ["B", 5, 15, 25],
    ["C", 8, 12, 18],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, "报表");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const relsHead =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<Relationships ${MEDIA_REL_NS}>`;
  const sheetRelsPath = "xl/worksheets/_rels/sheet1.xml.rels";
  const currentRels = files[sheetRelsPath]
    ? strFromU8(files[sheetRelsPath]!)
    : `${relsHead}</Relationships>`;
  files[sheetRelsPath] = strToU8(
    currentRels.replace(
      "</Relationships>",
      '<Relationship Id="rIdMediaDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>',
    ),
  );
  files["xl/drawings/drawing1.xml"] = strToU8(
    `<xdr:wsDr ${MEDIA_DRAWING_NS}>` +
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Logo" descr="公司 Logo"/></xdr:nvPicPr>' +
      '<xdr:blipFill><a:blip r:embed="rIdImg"/></xdr:blipFill>' +
      '<xdr:spPr><a:xfrm rot="5400000"/></xdr:spPr></xdr:pic>' +
      "</xdr:twoCellAnchor>" +
      "<xdr:twoCellAnchor>" +
      `<xdr:from><xdr:col>${chartOutside ? 5 : 1}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
      `<xdr:to><xdr:col>${chartOutside ? 12 : 4}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${chartOutside ? 10 : 4}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
      '<xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="3" name="Chart 1"/></xdr:nvGraphicFramePr>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<c:chart r:id="rIdChart"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
      "</xdr:twoCellAnchor>" +
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      '<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="4" name="Callout"/></xdr:nvSpPr>' +
      '<xdr:spPr><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>' +
      '<a:solidFill><a:srgbClr val="FFF2CC"/></a:solidFill>' +
      '<a:ln w="9525"><a:solidFill><a:srgbClr val="D6B656"/></a:solidFill></a:ln></xdr:spPr>' +
      '<xdr:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>' +
      '<a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="1100">' +
      '<a:solidFill><a:srgbClr val="7F6000"/></a:solidFill></a:rPr>' +
      "<a:t>重点提示</a:t></a:r></a:p></xdr:txBody></xdr:sp>" +
      "</xdr:twoCellAnchor>" +
      (withConnector
        ? "<xdr:twoCellAnchor>" +
          "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
          "<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
          '<xdr:cxnSp><xdr:nvCxnSpPr><xdr:cNvPr id="5" name="Connector"/></xdr:nvCxnSpPr>' +
          '<xdr:spPr><a:xfrm flipV="1"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>' +
          '<a:prstGeom prst="line"><a:avLst/></a:prstGeom>' +
          '<a:ln w="19050"><a:solidFill><a:srgbClr val="2563EB"/></a:solidFill>' +
          '<a:tailEnd type="triangle"/></a:ln></xdr:spPr></xdr:cxnSp>' +
          "</xdr:twoCellAnchor>"
        : "") +
      "</xdr:wsDr>",
  );
  files["xl/drawings/_rels/drawing1.xml.rels"] = strToU8(
    `<Relationships ${MEDIA_REL_NS}>` +
      `<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${
        complex ? "../media/legacy.emf" : "../media/image1.png"
      }"/>` +
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
      "</Relationships>",
  );
  files[complex ? "xl/media/legacy.emf" : "xl/media/image1.png"] =
    new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  files["xl/charts/chart1.xml"] = strToU8(
    complex
      ? '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
          "<c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>渠道占比</a:t></a:r></a:p></c:rich></c:tx></c:title>" +
          "<c:plotArea><c:radarChart/></c:plotArea></c:chart></c:chartSpace>"
      : '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
          "<c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>月度销售</a:t></a:r></a:p></c:rich></c:tx></c:title>" +
          '<c:plotArea><c:barChart><c:barDir val="col"/>' +
          '<c:ser><c:idx val="0"/><c:order val="0"/>' +
          "<c:tx><c:strRef><c:strCache><c:pt idx=\"0\"><c:v>销售额</c:v></c:pt></c:strCache></c:strRef></c:tx>" +
          "<c:cat><c:strRef><c:strCache><c:ptCount val=\"3\"/>" +
          '<c:pt idx="0"><c:v>一月</c:v></c:pt><c:pt idx="1"><c:v>二月</c:v></c:pt><c:pt idx="2"><c:v>三月</c:v></c:pt>' +
          "</c:strCache></c:strRef></c:cat>" +
          "<c:val><c:numRef><c:numCache><c:ptCount val=\"3\"/> " +
          '<c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt><c:pt idx="2"><c:v>30</c:v></c:pt>' +
          "</c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea>" +
          '<c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>',
  );
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造带自动筛选区域的工作簿 */
function makeFilterWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["名称", "金额", "备注"],
    ["甲", 20, "首笔"],
    ["乙", 30, "次笔"],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, "数据");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  files["xl/worksheets/sheet1.xml"] = strToU8(
    strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
      "</worksheet>",
      '<autoFilter ref="A1:C3">' +
        '<filterColumn colId="1"><filters><filter val="20"/><filter val="30"/></filters></filterColumn>' +
        '<filterColumn colId="2"><customFilters><customFilter operator="greaterThan" val="5"/></customFilters></filterColumn>' +
        "</autoFilter></worksheet>",
    ),
  );
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造「冻结行列 + 隐藏行列」的工作簿（冻结偏移需跳过隐藏行列尺寸） */
function makeFrozenHiddenWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["A1", "B1", "C1"],
    ["A2", "B2", "C2"],
    ["A3", "B3", "C3"],
  ]);
  ws["!cols"] = [{ wch: 12 }, { wch: 12, hidden: true }, { wch: 12 }];
  ws["!rows"] = [{ hpt: 20 }, { hpt: 20, hidden: true }, { hpt: 20 }];
  XLSX.utils.book_append_sheet(wb, ws, "冻结隐藏");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    /<sheetView\b([^>]*?)\/>/,
    '<sheetView$1><pane xSplit="3" ySplit="3" topLeftCell="D4" activePane="bottomRight" state="frozen"/></sheetView>',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造带打印区域与页面设置的工作簿 */
function makePrintSetupWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["A", "B", "C"],
    [1, 2, 3],
    [4, 5, 6],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, "打印");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  files["xl/workbook.xml"] = strToU8(
    strFromU8(files["xl/workbook.xml"]!).replace(
      "</workbook>",
      '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">\'打印\'!$A$1:$B$2</definedName></definedNames></workbook>',
    ),
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(
    strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
      "</worksheet>",
      '<pageSetup orientation="landscape" paperSize="9" scale="80"/></worksheet>',
    ),
  );
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造带行分组（第 2–4 行 outlineLevel=1）的工作簿；anchorHidden 时隐藏分组下方锚点行 */
function makeOutlineWorkbookBlob(anchorHidden = false): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["表头"],
    ["一"],
    ["二"],
    ["三"],
    ["合计"],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, "分组");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  let sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!);
  for (const rowNo of [2, 3, 4]) {
    sheet = sheet.replace(
      new RegExp(`(<row\\b[^>]*?\\br="${rowNo}"[^>]*?)(/?>)`),
      '$1 outlineLevel="1"$2',
    );
  }
  if (anchorHidden) {
    sheet = sheet.replace(
      /(<row\b[^>]*?\br="5"[^>]*?)(\/?>)/,
      '$1 hidden="1"$2',
    );
  }
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 手工补丁构造带列分组（第 2–3 列 outlineLevel=1）的工作簿 */
function makeOutlineColsWorkbookBlob(): Blob {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([["一", "二", "三", "四"]]);
  XLSX.utils.book_append_sheet(wb, ws, "分组列");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const files = unzipSync(new Uint8Array(buf));
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!).replace(
    "<sheetData>",
    '<cols><col min="2" max="3" outlineLevel="1"/></cols><sheetData>',
  );
  files["xl/worksheets/sheet1.xml"] = strToU8(sheet);
  return new Blob([zipSync(files)]);
}

/** 500 行大表（触发虚拟滚动） */
function makeVirtualRowsBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const rows = Array.from({ length: 500 }, (_, index) => [
    `行${index + 1}`,
    index + 1,
    index + 2,
    index + 3,
    index + 4,
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "大表");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** 60 列宽表（触发列虚拟滚动） */
function makeVirtualColsBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const header = Array.from({ length: 60 }, (_, index) => `列${index + 1}`);
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([header, header.map((_, index) => index + 1)]),
    "宽表",
  );
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

const file: FileInfo = {
  id: "demo.xlsx",
  name: "demo.xlsx",
  size: 1024,
  mtime: 1000,
  path: "/docs/demo.xlsx",
};

/** 未换行长文本 + 右侧空白单元格（Excel 允许溢出显示） */
function makeOverflowWorkbookBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["这是一段很长的不会换行的文本内容需要溢出显示到右侧空白单元格", "", "右侧有内容"],
    ["短文本", "非空", ""],
  ]);
  ws["!cols"] = [{ wch: 10 }, { wch: 12 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws, "溢出");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

describe("XlsxRenderer 表格预览", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    downloadMock.mockReset();
    editDocMock.mockReset();
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/demo.xlsx",
      output: "已在共享草稿应用",
    });
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeWorkbookBuffer()]),
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    useOfficeStore.setState({
      previewCache: {},
      previewState: "idle",
      previewError: null,
      selectedFile: null,
      previewAnchor: null,
      pendingFocusAnchor: null,
      composerRefs: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("页内编辑：双击单元格/公式单元格输入并提交 set / set_formula", async () => {
    useOfficeStore.setState({ selectedFile: file, previewCache: {} });
    try {
      const { container } = render(<XlsxRenderer file={file} />);
      await screen.findByText("苹果");
      const cell = container.querySelector('[data-cell="0:0"]')!;
      fireEvent.doubleClick(cell);
      const input = (await screen.findByTestId(
        "xlsx-inline-editor",
      )) as HTMLInputElement;
      expect(input.value).toBe("名称");
      fireEvent.change(input, { target: { value: "新名称" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(editDocMock).toHaveBeenCalledWith("/docs/demo.xlsx", {
          op: "set",
          path: "/汇总/A1",
          props: { value: "新名称" },
        }),
      );

      fireEvent.doubleClick(container.querySelector('[data-cell="1:1"]')!);
      const formulaInput = (await screen.findByTestId(
        "xlsx-inline-editor",
      )) as HTMLInputElement;
      expect(formulaInput.value).toBe("=SUM(10,2)");
      fireEvent.change(formulaInput, { target: { value: "=SUM(1,2)" } });
      fireEvent.keyDown(formulaInput, { key: "Enter" });
      await waitFor(() =>
        expect(editDocMock).toHaveBeenCalledWith("/docs/demo.xlsx", {
          op: "set_formula",
          path: "/汇总/B2",
          props: { formula: "=SUM(1,2)" },
        }),
      );
    } finally {
      useOfficeStore.setState({ selectedFile: null });
    }
  });

  it("页内编辑失败：展示错误并保留输入框", async () => {
    editDocMock.mockResolvedValueOnce({
      ok: false,
      error: "单元格值非法",
    });
    useOfficeStore.setState({ selectedFile: file, previewCache: {} });
    try {
      const { container } = render(<XlsxRenderer file={file} />);
      await screen.findByText("苹果");
      fireEvent.doubleClick(container.querySelector('[data-cell="0:0"]')!);
      const input = (await screen.findByTestId("xlsx-inline-editor")) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "坏值" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(
        await screen.findByTestId("xlsx-inline-edit-error"),
      ).toHaveTextContent("单元格值非法");
      expect(screen.getByTestId("xlsx-inline-editor")).toBeTruthy();
    } finally {
      useOfficeStore.setState({ selectedFile: null });
    }
  });

  it("渲染首个 sheet 并可切换工作表 tab", async () => {
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("苹果")).toBeInTheDocument();
    expect(screen.getByText("汇总")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "汇总" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(screen.getByRole("tab", { name: "明细" }));
    expect(screen.getByText("明细项")).toBeInTheDocument();
    expect(screen.queryByText("苹果")).toBeNull();

    // 列标与行号
    expect(container.querySelector("thead")?.textContent).toContain("A");
    expect(container.querySelector("tbody")?.textContent).toContain("1");
  });

  it("渲染内嵌图片与常用柱状图（轻量 SVG），不再只提示不支持", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeMediaWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("名称")).toBeInTheDocument();
    const image = await screen.findByTestId("xlsx-image");
    expect(image).toHaveAttribute("alt", "公司 Logo");
    expect(image.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(parseFloat((image as HTMLElement).style.left)).toBeGreaterThan(0);
    expect(parseFloat((image as HTMLElement).style.width)).toBeGreaterThan(0);
    expect((image as HTMLElement).style.transform).toContain("rotate(90deg)");

    const chart = await screen.findByTestId("xlsx-chart");
    expect(chart).toHaveAttribute("data-chart-kind", "column");
    const svg = chart.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.textContent).toContain("月度销售");
    expect(svg?.textContent).toContain("一月");
    expect(svg?.textContent).toContain("销售额");
    const shape = await screen.findByTestId("xlsx-shape");
    expect(shape).toHaveAttribute("data-shape-geometry", "roundRect");
    expect(shape).toHaveTextContent("重点提示");
    expect(shape.style.borderRadius).not.toBe("");
    expect(shape.style.border).toContain("1px solid");
    expect(shape.style.color).toBe("rgb(127, 96, 0)");
    expect(container.querySelector('[data-testid="xlsx-unsupported-notice"]')).toBeNull();
  });

  it("图表锚点位于已用数据区域之外时仍按默认列宽/行高外推渲染", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeMediaWorkbookBlob(false, false, true),
    });
    render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("名称")).toBeInTheDocument();
    const chart = await screen.findByTestId("xlsx-chart");
    expect(parseFloat((chart as HTMLElement).style.width)).toBeGreaterThan(0);
    expect(parseFloat((chart as HTMLElement).style.height)).toBeGreaterThan(0);
    expect(chart.querySelector("svg")?.textContent).toContain("月度销售");
  });

  it("渲染 Excel 连接线与箭头端点", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeMediaWorkbookBlob(false, true),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    expect(await screen.findByText("名称")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByTestId("xlsx-shape")).toHaveLength(2);
    });
    const connector = container.querySelector(
      '[data-testid="xlsx-shape"][data-shape-geometry="line"]',
    );
    expect(connector).not.toBeNull();
    const line = connector?.querySelector("svg line");
    expect(line).not.toBeNull();
    expect(line?.getAttribute("stroke")).toBe("#2563EB");
    expect(line?.getAttribute("stroke-width")).toBe("2");
    expect(connector?.querySelector("svg polygon")).not.toBeNull();
  });

  it("复杂图表与 EMF 图片降级为占位并给出准确提示", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeMediaWorkbookBlob(true),
    });
    render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("名称")).toBeInTheDocument();
    const chartPlaceholder = screen.getByTestId("xlsx-chart-placeholder");
    expect(chartPlaceholder).toHaveTextContent("渠道占比");
    expect(chartPlaceholder).toHaveTextContent("此图表类型暂不支持预览");
    expect(chartPlaceholder).toHaveTextContent("radarChart");

    const imagePlaceholder = screen.getByTestId("xlsx-image-placeholder");
    expect(imagePlaceholder).toHaveTextContent("EMF 图片暂不支持预览");

    const notice = screen.getByTestId("xlsx-unsupported-notice");
    expect(notice).toHaveTextContent("部分复杂图表");
    expect(notice).toHaveTextContent("部分格式不支持的图片");
  });

  it("渲染共享字符串富文本 run 样式", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeRichTextWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    const red = await screen.findByText("红字");
    expect(red.tagName).toBe("SPAN");
    expect(red).toHaveStyle({ color: "#FF0000", fontWeight: "700" });
    expect(screen.getByText("普通")).toBeInTheDocument();
    expect(
      container.querySelector('td[data-cell="0:0"]')?.textContent,
    ).toContain("红字普通");
  });

  it("渲染超链接与关闭网格线状态", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeAnnotatedWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    const link = await screen.findByRole("link", { name: "官网" });
    expect(link).toHaveAttribute("href", "https://example.com/");
    expect(link).toHaveAttribute("target", "_blank");
    const cell = container.querySelector('td[data-cell="0:0"]');
    expect(cell?.className).toContain("border-transparent");
  });

  it("内部超链接点击跳转到目标工作表与单元格", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeAnnotatedWorkbookBlob(),
    });
    render(<XlsxRenderer file={file} />);
    const internal = await screen.findByRole("link", { name: "跳转" });
    expect(internal).toHaveAttribute("href", "#其他!A1");
    fireEvent.click(internal);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "其他" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
        "目标",
      );
    });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1");
  });

  it("zoom 由表格自身消费（CSS zoom），不依赖外层 scale", async () => {
    const { container } = render(<XlsxRenderer file={file} zoom={150} />);
    await screen.findByText("苹果");
    const table = container.querySelector("table")!;
    expect(table).toHaveAttribute("data-zoom", "150");
    expect(table.style.zoom).toBe("1.5");
  });

  it("工作表栏左右按钮循环切换工作表", async () => {
    render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByTestId("xlsx-next-sheet"));
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(screen.getByTestId("xlsx-next-sheet"));
    expect(screen.getAllByRole("tab")[0]).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(screen.getByTestId("xlsx-prev-sheet"));
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("切换工作表后激活标签滚动到可见区域", async () => {
    render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    const scrollSpy = Element.prototype.scrollIntoView as ReturnType<
      typeof vi.fn
    >;
    scrollSpy.mockClear();
    fireEvent.click(screen.getByTestId("xlsx-next-sheet"));
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
  });

  it("隐藏工作表默认不显示，可展开显示并切换", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeHiddenSheetBuffer()]),
    });
    render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("可见数据")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "隐藏" })).toBeNull();
    const toggle = screen.getByTestId("xlsx-toggle-hidden-sheets");
    expect(toggle).toHaveTextContent("显示隐藏工作表（1）");

    fireEvent.click(toggle);
    const hiddenTab = screen.getByRole("tab", { name: "隐藏" });
    expect(hiddenTab).toHaveAttribute("data-sheet-hidden", "true");
    fireEvent.click(hiddenTab);
    expect(screen.getByText("隐藏数据")).toBeInTheDocument();
    expect(screen.queryByText("可见数据")).toBeNull();
  });

  it("冻结行列与隐藏行列交错：表头同步 sticky 且偏移跳过隐藏尺寸", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeFrozenHiddenWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("A1");

    // 隐藏行列不渲染
    expect(container.querySelector('[data-row-header="1"]')).toBeNull();
    expect(container.querySelector('[data-col-header="1"]')).toBeNull();

    const rowHeader0 = container.querySelector(
      '[data-row-header="0"]',
    ) as HTMLElement;
    const rowHeader2 = container.querySelector(
      '[data-row-header="2"]',
    ) as HTMLElement;
    expect(rowHeader0.className).toContain("sticky");
    expect(rowHeader0.style.top).toBe("28px");
    // 冻结第 3 行顶部偏移 = 表头 28 + 可视第 1 行高 27（跳过隐藏第 2 行）
    expect(rowHeader2.style.top).toBe("55px");

    const colHeader0 = container.querySelector(
      '[data-col-header="0"]',
    ) as HTMLElement;
    const colHeader2 = container.querySelector(
      '[data-col-header="2"]',
    ) as HTMLElement;
    expect(colHeader0.className).toContain("sticky");
    expect(colHeader0.style.left).toBe("44px");
    const col0Width = parseFloat(
      (container.querySelectorAll("colgroup col")[1] as HTMLElement).style
        .width,
    );
    // 冻结第 3 列左侧偏移 = 行号列 44 + 可视第 1 列宽（跳过隐藏第 2 列）
    expect(colHeader2.style.left).toBe(`${44 + col0Width}px`);

    const cell = container.querySelector('[data-cell="2:2"]') as HTMLElement;
    expect(cell.style.top).toBe("55px");
    expect(cell.style.left).toBe(`${44 + col0Width}px`);
  });

  it("打印设置只读提示与打印区域虚线框", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makePrintSetupWorkbookBlob(),
    });
    render(<XlsxRenderer file={file} />);
    await waitFor(() =>
      expect(screen.getByTestId("xlsx-print-setup")).toBeInTheDocument(),
    );

    const setup = screen.getByTestId("xlsx-print-setup");
    expect(setup).toHaveTextContent("打印设置（只读）");
    expect(setup).toHaveTextContent("横向");
    expect(setup).toHaveTextContent("纸张 A4");
    expect(setup).toHaveTextContent("缩放 80%");
    expect(setup).toHaveTextContent("打印区域 A1:B2");

    const area = screen.getByTestId("xlsx-print-area");
    expect(parseFloat(area.style.width)).toBeGreaterThan(0);
    expect(parseFloat(area.style.height)).toBeGreaterThan(0);
  });

  it("行分组可折叠/展开（折叠后隐藏分组行）", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeOutlineWorkbookBlob(),
    });
    render(<XlsxRenderer file={file} />);
    await screen.findByText("合计");
    expect(screen.getByText("一")).toBeInTheDocument();
    expect(screen.getByText("二")).toBeInTheDocument();
    expect(screen.getByText("三")).toBeInTheDocument();

    const toggle = screen.getByTestId("xlsx-row-group-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(screen.getByTestId("xlsx-row-group-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("一")).toBeNull();
    expect(screen.queryByText("二")).toBeNull();
    expect(screen.queryByText("三")).toBeNull();
    expect(screen.getByText("合计")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("xlsx-row-group-toggle"));
    expect(screen.getByText("一")).toBeInTheDocument();
    expect(screen.getByText("三")).toBeInTheDocument();
  });

  it("分组下方锚点行被隐藏时折叠按钮顺延到其他可见行", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeOutlineWorkbookBlob(true),
    });
    render(<XlsxRenderer file={file} />);
    await screen.findByText("表头");
    expect(screen.queryByText("合计")).toBeNull();

    const toggle = screen.getByTestId("xlsx-row-group-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(screen.queryByText("一")).toBeNull();
    expect(screen.queryByText("二")).toBeNull();
    expect(screen.queryByText("三")).toBeNull();
    expect(screen.getByTestId("xlsx-row-group-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("列分组可折叠/展开（折叠后隐藏分组列）", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeOutlineColsWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("一");

    expect(container.querySelector('[data-col-header="1"]')).not.toBeNull();
    expect(container.querySelector('[data-col-header="2"]')).not.toBeNull();
    const toggle = screen.getByTestId("xlsx-col-group-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(toggle);
    expect(container.querySelector('[data-col-header="1"]')).toBeNull();
    expect(container.querySelector('[data-col-header="2"]')).toBeNull();
    expect(container.querySelector('[data-col-header="0"]')).not.toBeNull();
    expect(container.querySelector('[data-col-header="3"]')).not.toBeNull();

    fireEvent.click(screen.getByTestId("xlsx-col-group-toggle"));
    expect(container.querySelector('[data-col-header="1"]')).not.toBeNull();
    expect(container.querySelector('[data-col-header="2"]')).not.toBeNull();
  });

  it("大表按视口虚拟滚动仅渲染附近行，滚动后更新窗口", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeVirtualRowsBuffer()]),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("行1");

    const initialHeaders = Array.from(
      container.querySelectorAll("[data-row-header]"),
    ).map((node) => Number(node.getAttribute("data-row-header")));
    expect(initialHeaders.length).toBeGreaterThan(0);
    expect(initialHeaders.length).toBeLessThan(80);
    expect(initialHeaders).toContain(0);
    expect(screen.getByTestId("xlsx-row-spacer-bottom")).toBeInTheDocument();

    const scroller = container.querySelector(
      ".office-preview-scroll",
    ) as HTMLElement;
    scroller.scrollTop = 3000;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      const headers = Array.from(
        container.querySelectorAll("[data-row-header]"),
      ).map((node) => Number(node.getAttribute("data-row-header")));
      expect(headers.some((index) => index >= 80)).toBe(true);
      expect(headers).not.toContain(0);
    });
  });

  it("大表缺省行高估算与渲染一致，滚动到底部仍渲染最后一行", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeVirtualRowsBuffer()]),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("行1");

    const scroller = container.querySelector(
      ".office-preview-scroll",
    ) as HTMLElement;
    // 500 行按 25px 估算：表头 28 + 500×25 - 视口 600
    scroller.scrollTop = 28 + 500 * 25 - 600;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      const headers = Array.from(
        container.querySelectorAll("[data-row-header]"),
      ).map((node) => Number(node.getAttribute("data-row-header")));
      expect(headers).toContain(499);
    });
    expect(screen.getByText("行500")).toBeInTheDocument();
    const lastRow = container.querySelector('[data-row-header="499"]')!.closest("tr");
    expect((lastRow as HTMLElement).style.height).toBe("25px");
  });

  it("宽表按视口虚拟滚动仅渲染附近列，横向滚动后更新窗口", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeVirtualColsBuffer()]),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("列1");

    const initialCols = Array.from(
      container.querySelectorAll("[data-col-header]"),
    ).map((node) => Number(node.getAttribute("data-col-header")));
    expect(initialCols.length).toBeGreaterThan(0);
    expect(initialCols.length).toBeLessThan(40);
    expect(initialCols).toContain(0);
    expect(initialCols).not.toContain(59);

    const scroller = container.querySelector(
      ".office-preview-scroll",
    ) as HTMLElement;
    scroller.scrollLeft = 3000;
    fireEvent.scroll(scroller);
    await waitFor(() => {
      const cols = Array.from(
        container.querySelectorAll("[data-col-header]"),
      ).map((node) => Number(node.getAttribute("data-col-header")));
      expect(cols.some((index) => index >= 30)).toBe(true);
      expect(cols).not.toContain(0);
    });
  });

  it("自动筛选表头显示只读下拉标记与筛选条件弹层", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeFilterWorkbookBlob(),
    });
    render(<XlsxRenderer file={file} />);
    await screen.findByText("名称");

    const buttons = screen.getAllByTestId("xlsx-filter-button");
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).not.toHaveAttribute("data-filter-active");
    expect(buttons[1]).toHaveAttribute("data-filter-active", "true");

    fireEvent.click(buttons[1]!);
    const popup = screen.getByTestId("xlsx-filter-popup");
    expect(popup).toHaveTextContent("筛选条件（只读）");
    expect(popup).toHaveTextContent("可选值：20、30");
    expect(popup).toHaveTextContent("不会修改或应用筛选");

    fireEvent.click(screen.getByLabelText("关闭"));
    expect(screen.queryByTestId("xlsx-filter-popup")).toBeNull();

    fireEvent.click(buttons[2]!);
    expect(screen.getByTestId("xlsx-filter-popup")).toHaveTextContent("> 5");
  });

  it("名称框支持单元格/区域/跨表地址跳转", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1");

    fireEvent.click(screen.getByTestId("xlsx-address"));
    const input = screen.getByTestId("xlsx-name-box-input");
    fireEvent.change(input, { target: { value: "B2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("B2");
    expect(
      container.querySelector('[data-cell="1:1"]')?.className,
    ).toContain("bg-blue-100");
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );

    fireEvent.click(screen.getByTestId("xlsx-address"));
    const rangeInput = screen.getByTestId("xlsx-name-box-input");
    fireEvent.change(rangeInput, { target: { value: "A1:B2" } });
    fireEvent.keyDown(rangeInput, { key: "Enter" });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");

    fireEvent.click(screen.getByTestId("xlsx-address"));
    const sheetInput = screen.getByTestId("xlsx-name-box-input");
    fireEvent.change(sheetInput, { target: { value: "明细!A1" } });
    fireEvent.keyDown(sheetInput, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "明细" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(
      container.querySelector('[data-cell="0:0"]')?.textContent,
    ).toContain("明细项");
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1");
  });

  it("无缓存公式可计算时回填结果并保留公式", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeComputedFormulaBuffer()]),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("值");
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText("8")).toBeInTheDocument();
    expect(screen.queryByTestId("xlsx-formula-warning")).toBeNull();
    fireEvent.click(container.querySelector('[data-cell="1:1"]')!);
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(A2:A3)",
    );
  });

  it("公式无缓存结果时在公式栏给出告警，点击展开说明", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeMissingFormulaBuffer()]),
    });
    render(<XlsxRenderer file={file} />);

    const warning = await screen.findByTestId("xlsx-formula-warning");
    expect(warning).toHaveTextContent("! 1 个公式无结果");
    expect(screen.queryByTestId("xlsx-formula-warning-detail")).toBeNull();

    fireEvent.click(warning);
    const detail = screen.getByTestId("xlsx-formula-warning-detail");
    expect(detail).toHaveTextContent("无法在预览中自动求值");
  });

  it("单元格纯色填充按背景色渲染", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeFilledWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("已填充")).toBeInTheDocument();
    const cell = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    expect(cell.style.backgroundColor).toBe("rgb(255, 242, 204)");
  });

  it("渲染单元格字体/边框/对齐样式", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeStyledWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("带样式")).toBeInTheDocument();
    const cell = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    expect(cell.style.fontWeight).toBe("700");
    expect(cell.style.fontStyle).toBe("italic");
    expect(cell.style.fontSize).toBe("18.67px");
    expect(cell.style.color).toBe("rgb(17, 34, 51)");
    expect(cell.style.textAlign).toBe("center");
    expect(cell.style.verticalAlign).toBe("top");
    expect(cell.style.whiteSpace).toBe("pre-wrap");
    expect(cell.style.borderLeft).toContain("1px");
    expect(cell.style.borderBottom).toContain("double");
  });

  it("空白但有填充的单元格也渲染样式（不再跳过无值样式单元格）", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeEmptyStyledWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("有值")).toBeInTheDocument();
    const emptyCell = container.querySelector(
      '[data-cell="0:1"]',
    ) as HTMLElement | null;
    expect(emptyCell).not.toBeNull();
    expect(emptyCell?.textContent).toBe("");
    expect(emptyCell?.style.backgroundColor).toBe("rgb(255, 242, 204)");
  });

  it("冻结窗格：冻结行列单元格使用 sticky 偏移", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeFrozenWorkbookBlob(),
    });
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("C")).toBeInTheDocument();
    const corner = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    const frozenRowCell = container.querySelector(
      '[data-cell="0:1"]',
    ) as HTMLElement;
    const frozenColCell = container.querySelector(
      '[data-cell="1:0"]',
    ) as HTMLElement;
    const normalCell = container.querySelector(
      '[data-cell="1:1"]',
    ) as HTMLElement;

    expect(corner.style.position).toBe("sticky");
    expect(corner.style.top).toBe("28px");
    expect(corner.style.left).toBe("44px");
    expect(frozenRowCell.style.position).toBe("sticky");
    expect(frozenRowCell.style.top).toBe("28px");
    expect(frozenRowCell.style.left).toBe("");
    expect(frozenColCell.style.position).toBe("sticky");
    expect(frozenColCell.style.left).toBe("44px");
    expect(frozenColCell.style.top).toBe("");
    expect(normalCell.style.position).toBe("");
    // 冻结单元格需实色背景遮挡滚动内容，并按行列交叉层级设置 z-index
    expect(corner.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(frozenRowCell.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(frozenColCell.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(corner.style.zIndex).toBe("15");
    expect(frozenRowCell.style.zIndex).toBe("10");
    expect(frozenColCell.style.zIndex).toBe("5");
  });

  it("点击公式单元格显示只读公式并可复制", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    const formulaCell = container.querySelector('[data-cell="1:1"]')!;
    fireEvent.click(formulaCell);
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );

    fireEvent.click(screen.getByLabelText("复制单元格"));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("12");
    });
    expect(screen.getByRole("status")).toHaveTextContent("已复制");
  });

  it("方向键移动单元格选中", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "ArrowRight" });
    expect(container.querySelector('[data-cell="0:1"]')?.className).toContain(
      "bg-blue-100",
    );
    fireEvent.keyDown(wrap, { key: "ArrowDown" });
    const selected = container.querySelector('[data-cell="1:1"]')!;
    expect(selected.className).toContain("bg-blue-100");
    fireEvent.click(selected);
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );
  });

  it("工作表搜索：命中高亮与计数、自动选中公式单元格、关闭后清理", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(screen.getByTestId("xlsx-search-toggle"));
    const input = screen.getByTestId("xlsx-search-input");
    fireEvent.change(input, { target: { value: "sum(" } });

    expect(screen.getByTestId("xlsx-search-count")).toHaveTextContent("1 / 1");
    const matched = container.querySelector('[data-cell="1:1"]')!;
    expect(matched.getAttribute("data-xlsx-match")).toBe("true");
    expect(matched.className).toContain("bg-blue-100");
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );

    fireEvent.change(input, { target: { value: "不存在" } });
    expect(screen.getByTestId("xlsx-search-count")).toHaveTextContent("无结果");
    expect(container.querySelectorAll("[data-xlsx-match]").length).toBe(0);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("xlsx-search-input")).toBeNull();
  });

  it("浏览器支持富文本剪贴板时同时写入 TSV 与 HTML 表格", async () => {
    const writeMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(), write: writeMock },
    });
    const originalClipboardItem = globalThis.ClipboardItem;
    class FakeClipboardItem {
      readonly data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    try {
      const { container } = render(<XlsxRenderer file={file} />);
      await screen.findByText("苹果");
      fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
      fireEvent.click(screen.getByLabelText("复制单元格"));

      await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1));
      const item = writeMock.mock.calls[0]?.[0]?.[0] as FakeClipboardItem;
      const text = await item.data["text/plain"]!.text();
      const html = await item.data["text/html"]!.text();
      expect(text).toBe("名称");
      expect(html).toBe("<table><tr><td>名称</td></tr></table>");
    } finally {
      vi.stubGlobal("ClipboardItem", originalClipboardItem);
    }
  });

  it("公式栏内容使用横向滚动而不是截断", async () => {
    render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    expect(screen.getByTestId("xlsx-formula-value").className).toContain(
      "overflow-x-auto",
    );
  });

  it("支持 Shift 点击 / Shift+方向键范围选择，并按 TSV 复制选区", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    const a1 = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    const b2 = container.querySelector('[data-cell="1:1"]') as HTMLElement;

    fireEvent.click(a1);
    fireEvent.click(b2, { shiftKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");
    expect(b2.getAttribute("data-range")).toBe("true");
    expect(b2.className).toContain("bg-blue-50");
    expect(a1.className).toContain("bg-blue-100");

    fireEvent.click(screen.getByLabelText("复制单元格"));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "名称\t金额\n苹果\t12",
      );
    });

    const wrap = a1.closest("div") as HTMLElement;
    fireEvent.click(a1);
    fireEvent.keyDown(wrap, { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B1");
    expect(container.querySelector('[data-cell="0:1"]')?.getAttribute("data-range")).toBe(
      "true",
    );
    fireEvent.keyDown(wrap, { key: "c", ctrlKey: true });
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
        "名称\t金额",
      );
    });
  });

  it("点击行列标题选择整列/整行、全选按钮与 Ctrl+A 全选", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(container.querySelector('[data-col-header="0"]')!);
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:A2");
    expect(
      container.querySelector('[data-cell="1:0"]')?.getAttribute("data-range"),
    ).toBe("true");

    fireEvent.click(container.querySelector('[data-row-header="1"]')!);
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A2:B2");
    expect(
      container.querySelector('[data-cell="1:1"]')?.getAttribute("data-range"),
    ).toBe("true");

    fireEvent.click(screen.getByTestId("xlsx-select-all"));
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");

    fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "a", ctrlKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");
  });

  it("选区状态栏显示计数/求和/平均值，纯文本选区不显示求和", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(container.querySelector('[data-cell="1:1"]')!);
    const stats = screen.getByTestId("xlsx-selection-stats");
    expect(stats).toHaveTextContent("计数 1");
    expect(stats).toHaveTextContent("求和 12");
    expect(stats).toHaveTextContent("平均值 12");

    fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
    const textStats = screen.getByTestId("xlsx-selection-stats");
    expect(textStats).toHaveTextContent("计数 1");
    expect(textStats).not.toHaveTextContent("求和");

    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "a", ctrlKey: true });
    const allStats = screen.getByTestId("xlsx-selection-stats");
    expect(allStats).toHaveTextContent("计数 4");
    expect(allStats).toHaveTextContent("求和 12");
    expect(allStats).toHaveTextContent("平均值 12");
  });

  it("同一 mtime 再次打开命中缓存，不重复下载", async () => {
    const first = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    expect(downloadMock).toHaveBeenCalledTimes(1);
    first.unmount();

    downloadMock.mockClear();
    render(<XlsxRenderer file={file} />);
    expect(await screen.findByText("苹果")).toBeInTheDocument();
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it("选中单元格后可「询问 AI 关于选区」：加入引用、TSV 摘录并预填输入框", async () => {
    const input = document.createElement("input");
    input.setAttribute("data-office-chat-input", "");
    document.body.appendChild(input);
    useOfficeStore.setState({
      selectedFile: file,
      composerRefs: [],
      previewAnchor: null,
    });
    try {
      const { container } = render(<XlsxRenderer file={file} />);
      await screen.findByText("苹果");

      fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
      const button = await screen.findByTestId("xlsx-ask-ai-selection");
      fireEvent.click(button);

      const refs = useOfficeStore.getState().composerRefs;
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        source: "selection",
        file: { id: "demo.xlsx", ext: "xlsx" },
        anchor: {
          kind: "xlsx",
          sheetName: "汇总",
          range: "A1",
          activeCell: "A1",
          selectionText: "名称",
        },
      });
      expect(input.value).toBe("请帮我分析选区「汇总!A1」：");
    } finally {
      input.remove();
    }
  });

  it("选区提供「让 AI 修改」入口：预填修改指令并携带选区引用", async () => {
    const input = document.createElement("input");
    input.setAttribute("data-office-chat-input", "");
    document.body.appendChild(input);
    useOfficeStore.setState({
      selectedFile: file,
      composerRefs: [],
      previewAnchor: null,
    });
    try {
      const { container } = render(<XlsxRenderer file={file} />);
      await screen.findByText("苹果");
      fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
      fireEvent.click(await screen.findByTestId("xlsx-ask-ai-edit"));
      expect(input.value).toBe("请按我的要求修改选区「汇总!A1」：");
      expect(useOfficeStore.getState().composerRefs[0]).toMatchObject({
        source: "selection",
        anchor: { kind: "xlsx", sheetName: "汇总", range: "A1" },
      });
    } finally {
      input.remove();
    }
  });

  it("消费 pendingFocusAnchor 切换到目标工作表与选区并清空请求", async () => {
    useOfficeStore.setState({
      selectedFile: file,
      pendingFocusAnchor: {
        fileId: "demo.xlsx",
        target: { kind: "xlsx", sheetName: "明细", range: "A1" },
      },
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "明细" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1");
    });
    expect(container.querySelector('[data-cell="0:0"]')?.textContent).toContain(
      "明细项",
    );
    expect(useOfficeStore.getState().pendingFocusAnchor).toBeNull();
  });

  it("未换行长文本向右溢出到空白单元格，遇到非空单元格停止", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeOverflowWorkbookBuffer()]),
    });
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("右侧有内容");

    const a1 = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    const spill = a1.querySelector('[data-xlsx-spill="true"]') as HTMLElement;
    expect(spill).not.toBeNull();
    expect(a1.style.overflow).toBe("visible");
    expect(spill.style.whiteSpace).toBe("nowrap");
    // 右侧空白 B1 不生成溢出包裹；A2 右侧 B2 非空 → 不溢出
    expect(
      container.querySelector('[data-cell="0:1"] [data-xlsx-spill="true"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-cell="1:0"] [data-xlsx-spill="true"]'),
    ).toBeNull();
  });
});
