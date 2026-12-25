import { describe, expect, it } from "vitest";
import { extractNoteFolder } from "../noteFolder";

describe("extractNoteFolder", () => {
  it("提取 notebooks / quick-notes 根下的相对文件夹", () => {
    expect(
      extractNoteFolder(
        "C:\\Users\\a\\.pyapp\\data\\notebooks\\工作\\项目\\n.md",
      ),
    ).toBe("工作/项目");
    expect(
      extractNoteFolder("/home/a/.pyapp/output/notebooks/sub/note.md"),
    ).toBe("sub");
    expect(
      extractNoteFolder("/home/a/.pyapp/knowledge/quick-notes/inbox/q.md"),
    ).toBe("inbox");
  });

  it("根目录直接存放或无法识别返回空串", () => {
    expect(
      extractNoteFolder("C:\\Users\\a\\.pyapp\\data\\notebooks\\plain.md"),
    ).toBe("");
    expect(extractNoteFolder("/tmp/other/file.md")).toBe("");
    expect(extractNoteFolder(undefined)).toBe("");
  });
});
