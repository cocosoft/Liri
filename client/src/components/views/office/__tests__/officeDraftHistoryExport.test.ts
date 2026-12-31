import { describe, expect, it, vi } from "vitest";
import {
  downloadDraftHistoryText,
  formatDraftHistoryText,
} from "../officeDraftHistoryExport";

describe("formatDraftHistoryText", () => {
  it("格式化 AI/人工操作、增删行、备注与定位", () => {
    const text = formatDraftHistoryText({
      fileName: "report.docx",
      revision: 2,
      operations: [
        {
          revision: 1,
          origin: "user",
          op: "set",
          summary: "人工修改",
          timestamp: 1,
        },
        {
          revision: 2,
          origin: "ai",
          op: "set",
          summary: "AI 修改正文",
          timestamp: 2,
          reference: "[[office:report.docx#docx:paragraph=2]]",
          changeSummary: {
            mode: "text",
            changed: true,
            summary: "AI 修改正文",
            additions: ["新正文"],
            removals: ["旧正文"],
            note: "补充说明",
          },
        },
      ],
    });
    expect(text).toContain("report.docx · 草稿修订历史 (revision 2)");
    expect(text).toContain("#1 [人工] 人工修改");
    expect(text).toContain("#2 [AI] AI 修改正文");
    expect(text).toContain("- 旧正文");
    expect(text).toContain("+ 新正文");
    expect(text).toContain("备注: 补充说明");
    expect(text).toContain("定位: [[office:report.docx#docx:paragraph=2]]");
  });

  it("空操作列表仅输出标题行", () => {
    const text = formatDraftHistoryText({
      fileName: "a.pdf",
      revision: 0,
      operations: [],
    });
    expect(text).toBe("a.pdf · 草稿修订历史 (revision 0)");
  });

  it("下载记录生成 txt 并释放对象 URL", () => {
    const createObjectURL = vi.fn(() => "blob:mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    let downloadedName = "";
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadedName = this.download;
      });
    downloadDraftHistoryText("history", "report.docx");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(downloadedName).toBe("report-draft-history.txt");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock");
    clickSpy.mockRestore();
  });
});
