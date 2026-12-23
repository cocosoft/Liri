import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { strToU8, zipSync } from "fflate";
import { extractXlsxRichText, extractXlsxRichTextRuns } from "../xlsxRichText";
import { buildSheetModel } from "../xlsxWorkbook";

const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function makeSharedStringsZip(): ArrayBuffer {
  const zipped = zipSync({
    "xl/styles.xml": strToU8(
      `${dec}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    ),
    "xl/sharedStrings.xml": strToU8(
      `${dec}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">` +
        "<si><t>普通文本</t></si>" +
        "<si>" +
        '<r><rPr><b/><i/><u/><strike/><sz val="16"/><rFont val="Arial"/><color rgb="FFFF0000"/></rPr><t>红字</t></r>' +
        '<r><rPr><color rgb="FF00FF00"/></rPr><t>绿字</t></r>' +
        '<r><t>普通</t></r>' +
        "</si></sst>",
    ),
  });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("xlsxRichText 共享字符串富文本", () => {
  it("解析共享字符串多 run 格式（仅返回含格式的条目）", () => {
    const runs = extractXlsxRichTextRuns(makeSharedStringsZip());
    expect(runs.has(0)).toBe(false);
    expect(runs.get(1)).toEqual([
      {
        text: "红字",
        bold: true,
        italic: true,
        underline: true,
        strike: true,
        fontSize: 16,
        fontFamily: "Arial",
        color: "#FF0000",
      },
      { text: "绿字", color: "#00FF00" },
      { text: "普通" },
    ]);
  });

  it("富文本写入单元格模型并同步纯文本", () => {
    const book = extractXlsxRichText(makeSharedStringsZip());
    const ws = XLSX.utils.aoa_to_sheet([["", ""]]);
    ws["A1"] = { t: "s", v: "红字绿字普通" };
    ws["B1"] = { t: "s", v: "普通文本" };
    const model = buildSheetModel(
      "Sheet1",
      ws,
      undefined,
      undefined,
      undefined,
      undefined,
      book.runs,
      new Map([
        ["A1", 1],
        ["B1", 0],
      ]),
    );
    expect(model.cells["0:0"]?.text).toBe("红字绿字普通");
    expect(model.cells["0:0"]?.richText).toHaveLength(3);
    expect(model.cells["0:0"]?.richText?.[0]).toMatchObject({
      bold: true,
      color: "#FF0000",
      fontSize: 16,
      fontFamily: "Arial",
    });
    expect(model.cells["0:1"]?.text).toBe("普通文本");
    expect(model.cells["0:1"]?.richText).toBeUndefined();
  });
});
