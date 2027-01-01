import { describe, expect, it, vi } from "vitest";
import {
  downloadDraftHistoryJson,
  downloadDraftHistoryText,
  filterDraftHistoryOperations,
  formatDraftHistoryJson,
  formatDraftHistoryText,
  formatDraftOperationTime,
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

  it("格式化操作时间：短格式 HH:mm 与完整时间，非法值返回空串", () => {
    const ts = new Date(2027, 0, 1, 9, 5, 3).getTime();
    expect(formatDraftOperationTime(ts)).toBe("09:05");
    expect(formatDraftOperationTime(ts, { full: true })).toBe(
      "2027-01-01 09:05:03",
    );
    expect(formatDraftOperationTime(Number.NaN)).toBe("");
  });

  it("按来源与时间范围叠加过滤操作", () => {
    const now = new Date(2027, 0, 1, 12, 0, 0).getTime();
    const ops = [
      { revision: 1, origin: "user" as const, timestamp: now - 30 * 60 * 1000 },
      { revision: 2, origin: "ai" as const, timestamp: now - 2 * 60 * 60 * 1000 },
      { revision: 3, origin: "ai" as const, timestamp: now - 3 * 24 * 60 * 60 * 1000 },
    ];
    expect(
      filterDraftHistoryOperations(ops, {
        origin: "ai",
        time: "1h",
        now,
      }).map((op) => op.revision),
    ).toEqual([]);
    expect(
      filterDraftHistoryOperations(ops, {
        origin: "ai",
        time: "today",
        now,
      }).map((op) => op.revision),
    ).toEqual([2]);
    expect(
      filterDraftHistoryOperations(ops, {
        origin: "ai",
        time: "7d",
        now,
      }).map((op) => op.revision),
    ).toEqual([2, 3]);
    expect(
      filterDraftHistoryOperations(ops, {
        origin: "all",
        time: "all",
        now,
      }).map((op) => op.revision),
    ).toEqual([1, 2, 3]);
  });

  it("关键字搜索匹配摘要、增删内容、备注与定位引用", () => {
    const now = 1000;
    const ops = [
      {
        revision: 1,
        origin: "user" as const,
        op: "set",
        summary: "人工修改标题",
        timestamp: now,
      },
      {
        revision: 2,
        origin: "ai" as const,
        op: "set",
        summary: "AI 修改正文",
        timestamp: now,
        reference: "[[office:a.docx#docx:paragraph=2]]",
        changeSummary: {
          mode: "text" as const,
          changed: true,
          summary: "AI 修改正文",
          additions: ["新增要点"],
          removals: ["旧段落"],
          note: "重写第二段",
        },
      },
    ];
    const search = (keyword: string) =>
      filterDraftHistoryOperations(ops, {
        origin: "all",
        time: "all",
        keyword,
        now,
      }).map((op) => op.revision);
    expect(search("标题")).toEqual([1]);
    expect(search("新增要点")).toEqual([2]);
    expect(search("重写第二段")).toEqual([2]);
    expect(search("paragraph=2")).toEqual([2]);
    expect(search("不存在")).toEqual([]);
    expect(
      filterDraftHistoryOperations(ops, {
        origin: "ai",
        time: "all",
        keyword: "标题",
        now,
      }),
    ).toEqual([]);
  });

  it("JSON 导出保留操作元数据字段", () => {
    const parsed = JSON.parse(
      formatDraftHistoryJson({
        fileName: "a.pdf",
        revision: 1,
        operations: [
          {
            revision: 1,
            origin: "ai",
            op: "annotation",
            summary: "添加高亮",
            timestamp: 123,
            reference: "[[office:a.pdf#pdf:page=1]]",
            changeSummary: {
              mode: "coarse",
              changed: true,
              summary: "添加高亮",
            },
          },
        ],
      }),
    ) as {
      fileName: string;
      revision: number;
      operations: Array<Record<string, unknown>>;
    };
    expect(parsed.fileName).toBe("a.pdf");
    expect(parsed.revision).toBe(1);
    expect(parsed.operations[0]).toMatchObject({
      revision: 1,
      origin: "ai",
      op: "annotation",
      summary: "添加高亮",
      timestamp: 123,
      reference: "[[office:a.pdf#pdf:page=1]]",
      changeSummary: {
        mode: "coarse",
        changed: true,
        summary: "添加高亮",
      },
    });
  });

  it("下载 JSON 生成 json 后缀文件", () => {
    const createObjectURL = vi.fn(() => "blob:json");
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
    downloadDraftHistoryJson("{}", "report.pdf");
    expect(downloadedName).toBe("report-draft-history.json");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:json");
    clickSpy.mockRestore();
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
