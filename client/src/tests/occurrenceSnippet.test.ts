import { describe, expect, it } from "vitest";
import { splitOccurrenceSnippet } from "../utils/occurrenceSnippet";

describe("occurrence snippet 高亮切分", () => {
  it("按 UTF-16 区间切出 before/match/after", () => {
    expect(splitOccurrenceSnippet("abcHello xyz", { start: 3, end: 8 })).toEqual({
      before: "abc",
      match: "Hello",
      after: " xyz",
    });
    expect(splitOccurrenceSnippet("中文查找结束", { start: 2, end: 4 })).toEqual({
      before: "中文",
      match: "查找",
      after: "结束",
    });
  });

  it("越界区间安全钳制", () => {
    expect(splitOccurrenceSnippet("abc", { start: -5, end: 99 })).toEqual({
      before: "",
      match: "abc",
      after: "",
    });
    expect(splitOccurrenceSnippet("abc", { start: 2, end: 1 })).toEqual({
      before: "ab",
      match: "",
      after: "c",
    });
  });
});
