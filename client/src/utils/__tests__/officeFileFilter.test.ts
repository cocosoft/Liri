import { describe, it, expect } from "vitest";
import {
  OFFICE_FILE_FILTERS,
  matchesOfficeFileFilter,
} from "../officeFileFilter";

describe("matchesOfficeFileFilter", () => {
  it("all 命中任意文件", () => {
    expect(matchesOfficeFileFilter("a.bin", "all")).toBe(true);
  });

  it("办公文档/图片/PDF 按精确类型过滤", () => {
    expect(matchesOfficeFileFilter("report.docx", "docx")).toBe(true);
    expect(matchesOfficeFileFilter("sheet.xlsx", "xlsx")).toBe(true);
    expect(matchesOfficeFileFilter("slides.pptx", "pptx")).toBe(true);
    expect(matchesOfficeFileFilter("shot.png", "image")).toBe(true);
    expect(matchesOfficeFileFilter("manual.pdf", "pdf")).toBe(true);
    expect(matchesOfficeFileFilter("report.docx", "pdf")).toBe(false);
  });

  it("文本分组含 markdown/json/yaml/纯文本", () => {
    for (const name of ["a.md", "data.json", "config.yaml", "notes.txt"]) {
      expect(matchesOfficeFileFilter(name, "text")).toBe(true);
    }
    expect(matchesOfficeFileFilter("main.ts", "text")).toBe(false);
  });

  it("代码分组含代码与 html", () => {
    expect(matchesOfficeFileFilter("index.ts", "code")).toBe(true);
    expect(matchesOfficeFileFilter("page.html", "code")).toBe(true);
    expect(matchesOfficeFileFilter("notes.txt", "code")).toBe(false);
  });

  it("其他分组含音视频与不支持格式", () => {
    expect(matchesOfficeFileFilter("song.mp3", "other")).toBe(true);
    expect(matchesOfficeFileFilter("clip.mp4", "other")).toBe(true);
    expect(matchesOfficeFileFilter("archive.zip", "other")).toBe(true);
    expect(matchesOfficeFileFilter("notes.txt", "other")).toBe(false);
  });

  it("筛选标签覆盖全部 key 且无重复", () => {
    const keys = OFFICE_FILE_FILTERS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe("all");
  });
});
