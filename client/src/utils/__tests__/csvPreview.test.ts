import { describe, expect, it } from "vitest";
import {
  detectDelimitedDelimiter,
  parseDelimitedText,
  parseDelimitedTextWithIssues,
} from "../csvPreview";

describe("csvPreview", () => {
  it("按扩展名识别 csv / tsv 分隔符", () => {
    expect(detectDelimitedDelimiter("data.csv")).toBe(",");
    expect(detectDelimitedDelimiter("DATA.CSV")).toBe(",");
    expect(detectDelimitedDelimiter("data.tsv")).toBe("\t");
    expect(detectDelimitedDelimiter("data.txt")).toBeNull();
  });

  it("解析普通 CSV 并忽略文末空行", () => {
    expect(parseDelimitedText("区域,Q1,Q2\n华东,100,200\n华南,150,180\n", ",")).toEqual([
      ["区域", "Q1", "Q2"],
      ["华东", "100", "200"],
      ["华南", "150", "180"],
    ]);
  });

  it("支持引号包裹、转义引号与字段内换行", () => {
    expect(
      parseDelimitedText('name,note\n"a,b","line1\nline2"\n"say ""hi""",ok', ","),
    ).toEqual([
      ["name", "note"],
      ["a,b", "line1\nline2"],
      ['say "hi"', "ok"],
    ]);
  });

  it("解析 TSV 并去除 BOM", () => {
    expect(parseDelimitedText("\uFEFFa\tb\n1\t2\r\n", "\t")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("合法引号（含跨行字段）不报告格式问题", () => {
    const result = parseDelimitedTextWithIssues(
      'name,note\n"a,b","line1\nline2"\n"say ""hi""",ok',
      ",",
    );
    expect(result.issue).toBeNull();
  });

  it("检测引号格式问题并定位行列", () => {
    expect(
      parseDelimitedTextWithIssues('a,b\n"未闭合,1', ",").issue,
    ).toEqual({ reason: "unterminated-quote", line: 2, column: 1 });
    expect(
      parseDelimitedTextWithIssues('"ab"x,c', ",").issue,
    ).toEqual({
      reason: "unexpected-character-after-quote",
      line: 1,
      column: 5,
    });
    expect(parseDelimitedTextWithIssues('ab"cd,e', ",").issue).toEqual({
      reason: "quote-in-unquoted-field",
      line: 1,
      column: 3,
    });
  });
});
