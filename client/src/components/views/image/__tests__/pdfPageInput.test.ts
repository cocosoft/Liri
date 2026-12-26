import { describe, expect, it } from "vitest";
import { parsePdfPageInput } from "../pdfPageInput";

describe("parsePdfPageInput", () => {
  it("解析单页、列表、范围与中文逗号", () => {
    expect(parsePdfPageInput("1")).toEqual([1]);
    expect(parsePdfPageInput("3,1,3")).toEqual([1, 3]);
    expect(parsePdfPageInput("1-3,5")).toEqual([1, 2, 3, 5]);
    expect(parsePdfPageInput("1，2-4")).toEqual([1, 2, 3, 4]);
  });

  it("非法输入返回空数组", () => {
    expect(parsePdfPageInput("")).toEqual([]);
    expect(parsePdfPageInput("0")).toEqual([]);
    expect(parsePdfPageInput("-1")).toEqual([]);
    expect(parsePdfPageInput("3-1")).toEqual([]);
    expect(parsePdfPageInput("abc")).toEqual([]);
    expect(parsePdfPageInput("1,,2")).toEqual([]);
  });
});
