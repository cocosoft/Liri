/**
 * 2026-12-03：会话文件去重必须识别同一文件的多种写法。
 * 真机复发：`output/a.png`、`output\a.png`、`E:\...\output\a.png` 被当成 3 条记录。
 */
import { describe, expect, it } from "vitest";
import { isSameSessionFilePath } from "../chat-file.slice";

describe("isSameSessionFilePath", () => {
  it("分隔符不同视为同一文件", () => {
    expect(isSameSessionFilePath("output/a.png", "output\\a.png")).toBe(true);
  });

  it("绝对路径与相对后缀视为同一文件", () => {
    expect(
      isSameSessionFilePath(
        "E:\\PY\\Documents\\CODES\\PY_APP\\output\\a.png",
        "output/a.png",
      ),
    ).toBe(true);
  });

  it("同一 basename 但不同目录不合并", () => {
    expect(isSameSessionFilePath("output/a.png", "cache/a.png")).toBe(false);
  });

  it("完全相同 / 不同文件", () => {
    expect(isSameSessionFilePath("output/a.png", "output/a.png")).toBe(true);
    expect(isSameSessionFilePath("output/a.png", "output/b.png")).toBe(false);
  });
});
