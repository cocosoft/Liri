// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { evaluateXlsxMissingFormulas } from "../xlsxFormula";

function makeWorkbook(): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  const data = XLSX.utils.aoa_to_sheet([
    [10, 20, 30],
    ["A", "B", "C"],
  ]);
  data.A1 = { t: "n", v: 10 };
  data.A2 = { t: "n", v: 20 };
  data.A3 = { t: "n", v: 30 };
  data["!ref"] = "A1:D6";
  data.B1 = { f: "SUM(A1:A3)", t: "z" } as XLSX.CellObject;
  data.B2 = { f: "AVERAGE(A1:A3)", t: "z" } as XLSX.CellObject;
  data.B3 = { f: "IF(A1>5, A2*2, A3)", t: "z" } as XLSX.CellObject;
  data.C1 = { f: '"合计："&SUM(A1:A3)', t: "z" } as XLSX.CellObject;
  data.C2 = { f: "ROUND(A1/3,2)", t: "z" } as XLSX.CellObject;
  data.C3 = { f: "MAX(A1:A3)-MIN(A1:A3)", t: "z" } as XLSX.CellObject;
  data.D1 = { f: "COUNT(A1:A3)+COUNTA(A1:C1)", t: "z" } as XLSX.CellObject;
  data.D2 = { f: "IF(A1=0, 0, 100/A1)", t: "z" } as XLSX.CellObject;
  data.D3 = { f: "IFERROR(1/0, 7)", t: "z" } as XLSX.CellObject;
  data.D4 = { f: "LEN(LEFT(\"ABCDEF\",3))", t: "z" } as XLSX.CellObject;
  data.D5 = { f: "销售数据!B2+1", t: "z" } as XLSX.CellObject;
  XLSX.utils.book_append_sheet(wb, data, "Sheet1");

  const other = XLSX.utils.aoa_to_sheet([["跨表", 99]]);
  other.B1 = { t: "s", v: "跨表值" };
  other.B2 = { t: "n", v: 99 };
  other["!ref"] = "A1:B2";
  XLSX.utils.book_append_sheet(wb, other, "销售数据");
  return wb;
}

describe("xlsxFormula 轻量公式求值", () => {
  it("计算常用函数、运算符、跨表引用并写回缓存值", () => {
    const wb = makeWorkbook();
    const result = evaluateXlsxMissingFormulas(wb);
    expect(result).toEqual({ evaluatedCount: 11, unresolvedCount: 0 });

    const ws = wb.Sheets["Sheet1"]!;
    expect(ws.B1).toMatchObject({ t: "n", v: 60 });
    expect(ws.B2).toMatchObject({ t: "n", v: 20 });
    expect(ws.B3).toMatchObject({ t: "n", v: 40 });
    expect(ws.C1).toMatchObject({ t: "s", v: "合计：60" });
    expect(ws.C2).toMatchObject({ t: "n", v: 3.33 });
    expect(ws.C3).toMatchObject({ t: "n", v: 20 });
    expect(ws.D1).toMatchObject({ t: "n", v: 6 });
    expect(ws.D2).toMatchObject({ t: "n", v: 10 });
    expect(ws.D3).toMatchObject({ t: "n", v: 7 });
    expect(ws.D4).toMatchObject({ t: "n", v: 3 });
    expect(ws.D5).toMatchObject({ t: "n", v: 100 });
  });

  it("不支持函数与循环引用保持未解析", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([[1]]);
    ws["!ref"] = "A1:C2";
    ws.B1 = { f: "UNKNOWNFN(A1)", t: "z" } as XLSX.CellObject;
    ws.C1 = { f: "C2+1", t: "z" } as XLSX.CellObject;
    ws.C2 = { f: "C1+1", t: "z" } as XLSX.CellObject;
    ws.B2 = { f: "A1*5", t: "z" } as XLSX.CellObject;
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const result = evaluateXlsxMissingFormulas(wb);
    expect(result).toEqual({ evaluatedCount: 1, unresolvedCount: 3 });
    expect(ws.B1).toMatchObject({ t: "z" });
    expect(ws.C1).toMatchObject({ t: "z" });
    expect(ws.C2).toMatchObject({ t: "z" });
    expect(ws.B2).toMatchObject({ t: "n", v: 5 });
  });
});
