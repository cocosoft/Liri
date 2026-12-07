/**
 * 2026-12-03：会话文件去重必须识别同一文件的多种写法。
 * 真机复发：`output/a.png`、`output\a.png`、`E:\...\output\a.png` 被当成 3 条记录。
 */
import { describe, expect, it } from "vitest";
import {
  inferFileType,
  isSameSessionFilePath,
  mergeProjectFiles,
} from "../chat-file.slice";
import type { FilePreview } from "@/types";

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

describe("mergeProjectFiles — 项目 sandbox 文件并入会话文件", () => {
  const sandboxPath = "C:\\Users\\me\\Documents\\LiriProjects\\proj_1";
  const result = {
    sandboxPath,
    files: [
      {
        name: "output/super-mario.html",
        path: "output/super-mario.html",
        size: 10,
        type: "html",
      },
      {
        name: "output/report.pdf",
        path: "output/report.pdf",
        size: 20,
        type: "pdf",
      },
      { name: "_probe.js", path: "_probe.js", size: 1, type: "js" },
      { name: "src/main.ts", path: "src/main.ts", size: 2, type: "ts" },
      {
        name: "dev_docs/notes.md",
        path: "dev_docs/notes.md",
        size: 3,
        type: "md",
      },
    ],
  };

  it("只收录交付类文件并拼成绝对路径", () => {
    const merged = mergeProjectFiles([], result);
    expect(merged.map((f) => f.path)).toEqual([
      `${sandboxPath}\\output\\super-mario.html`,
      `${sandboxPath}\\output\\report.pdf`,
    ]);
    expect(merged.every((f) => f.origin === "project")).toBe(true);
  });

  it("与已有相对路径记录按同文件去重", () => {
    const existing: FilePreview[] = [
      {
        path: "output/super-mario.html",
        name: "super-mario.html",
        content: "",
        type: "html",
        origin: "generated",
      },
    ];
    const merged = mergeProjectFiles(existing, result);
    expect(merged).toHaveLength(2);
    expect(merged[0].origin).toBe("generated");
  });

  it("sandboxPath 缺失时保持原列表", () => {
    expect(
      mergeProjectFiles([], { files: result.files, sandboxPath: "" }),
    ).toEqual([]);
  });
});

describe("inferFileType — 旧版 Office 扩展名", () => {
  it(".xls/.doc/.ppt 不再判为 unsupported", () => {
    expect(inferFileType("a.xls")).toBe("xlsx");
    expect(inferFileType("a.doc")).toBe("docx");
    expect(inferFileType("a.ppt")).toBe("pptx");
  });
});
