import { describe, expect, it } from "vitest";
import {
  packDocxDocument,
  packDocxFlow,
  type DocxFlowItem,
} from "../docxPagination";

describe("docxPagination 分页打包", () => {
  it("按累计高度分页，块间保留外边距", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>A</p>", height: 40, gapBefore: 0 },
      { kind: "block", html: "<p>B</p>", height: 50, gapBefore: 10 },
      { kind: "block", html: "<p>C</p>", height: 60, gapBefore: 10 },
    ];
    const pages = packDocxFlow(items, 100);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toBe("<p>A</p><p>B</p>");
    expect(pages[1]).toBe("<p>C</p>");
  });

  it("标题与紧随内容保持同页，避免页尾孤立标题", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>正文</p>", height: 70, gapBefore: 0 },
      { kind: "block", html: "<h2>小节</h2>", height: 30, gapBefore: 10 },
      { kind: "block", html: "<p>内容</p>", height: 50, gapBefore: 10 },
    ];
    const pages = packDocxFlow(items, 100);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toBe("<p>正文</p>");
    expect(pages[1]).toContain("<h2>小节</h2>");
    expect(pages[1]).toContain("<p>内容</p>");
  });

  it("超过整页高度的表格按行拆分，并在续页重复表头", () => {
    const table: DocxFlowItem = {
      kind: "table",
      shellHtml: "<table></table>",
      headerHtml: "<tr><td>表头</td></tr>",
      headerHeight: 20,
      rows: [1, 2, 3, 4, 5].map((n) => ({
        html: `<tr><td>R${n}</td></tr>`,
        height: 30,
      })),
      fullHtml: "<table><tbody>full</tbody></table>",
      fullHeight: 170,
      gapBefore: 0,
    };
    const pages = packDocxFlow([table], 100);
    expect(pages).toHaveLength(3);
    expect(pages[0]).toContain("<thead><tr><td>表头</td></tr></thead>");
    expect(pages[0]).toContain("R1");
    expect(pages[0]).toContain("R2");
    expect(pages[0]).not.toContain("R3");
    expect(pages[1]).toContain("<thead><tr><td>表头</td></tr></thead>");
    expect(pages[1]).toContain("R3");
    expect(pages[1]).toContain("R4");
    expect(pages[2]).toContain("R5");
  });

  it("表格跨页拆分时每个片段保留 colgroup 列宽定义", () => {
    const table: DocxFlowItem = {
      kind: "table",
      shellHtml:
        '<table style="width:400px;table-layout:fixed"><colgroup><col style="width:200px"><col style="width:200px"></colgroup></table>',
      headerHtml: "<tr><td>H1</td><td>H2</td></tr>",
      headerHeight: 20,
      rows: [1, 2, 3].map((n) => ({
        html: `<tr><td>R${n}</td><td>V</td></tr>`,
        height: 40,
      })),
      fullHtml: "<table></table>",
      fullHeight: 140,
      gapBefore: 0,
    };
    const pages = packDocxFlow([table], 100);
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect(page).toContain(
        '<colgroup><col style="width:200px"><col style="width:200px"></colgroup>',
      );
      expect(page).toContain("<thead><tr><td>H1</td><td>H2</td></tr></thead>");
    }
  });

  it("手动分页符强制换页（即使当前页仍有剩余高度）", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>A</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "block", html: "<p>B</p>", height: 20, gapBefore: 0 },
    ];
    const pages = packDocxFlow(items, 1000);
    expect(pages).toEqual(["<p>A</p>", "<p>B</p>"]);
  });

  it("连续手动分页符保留中间空白页（与 Word 一致）", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>A</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "pageBreak" },
      { kind: "block", html: "<p>B</p>", height: 20, gapBefore: 0 },
    ];
    const result = packDocxDocument(items, 1000);
    expect(result.pages).toEqual(["<p>A</p>", "", "<p>B</p>"]);
    expect(result.pageSections).toEqual([0, 0, 0]);
  });

  it("文首手动分页符产生空白首页", () => {
    const items: DocxFlowItem[] = [
      { kind: "pageBreak" },
      { kind: "block", html: "<p>A</p>", height: 20, gapBefore: 0 },
    ];
    const result = packDocxDocument(items, 1000);
    expect(result.pages).toEqual(["", "<p>A</p>"]);
  });

  it("奇偶页分节在物理页奇偶不符时补空白页（空白页归前一节）", () => {
    const oddItems: DocxFlowItem[] = [
      { kind: "block", html: "<p>封面</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      {
        kind: "sectionBreak",
        sectionIndex: 1,
        breakType: "oddPage",
      },
      { kind: "block", html: "<p>正文</p>", height: 20, gapBefore: 0 },
    ];
    const oddResult = packDocxDocument(oddItems, 1000);
    expect(oddResult.pages).toEqual(["<p>封面</p>", "", "<p>正文</p>"]);
    expect(oddResult.pageSections).toEqual([0, 0, 1]);

    const evenItems: DocxFlowItem[] = [
      { kind: "block", html: "<p>封面</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      {
        kind: "sectionBreak",
        sectionIndex: 1,
        breakType: "evenPage",
      },
      { kind: "block", html: "<p>正文</p>", height: 20, gapBefore: 0 },
    ];
    const evenResult = packDocxDocument(evenItems, 1000);
    expect(evenResult.pages).toEqual(["<p>封面</p>", "<p>正文</p>"]);
    expect(evenResult.pageSections).toEqual([0, 1]);
  });

  it("奇偶页分节按逻辑页码判定（分节重启页码后与物理页奇偶不同）", () => {
    // 物理第 3 页为奇数，但正文节重启页码后逻辑页码为 2（偶）⇒ oddPage 需补空白页
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>封面</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "sectionBreak", sectionIndex: 1 },
      { kind: "block", html: "<p>正文</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "sectionBreak", sectionIndex: 2, breakType: "oddPage" },
      { kind: "block", html: "<p>附录</p>", height: 20, gapBefore: 0 },
    ];
    const sections = [{}, { pageNumberStart: 1 }, {}];
    const result = packDocxDocument(items, 1000, sections);
    expect(result.pages).toEqual([
      "<p>封面</p>",
      "<p>正文</p>",
      "",
      "<p>附录</p>",
    ]);
    expect(result.pageSections).toEqual([0, 1, 1, 2]);

    // 物理第 4 页为偶数，但逻辑页码 3（奇）⇒ oddPage 不补空白页
    const items2: DocxFlowItem[] = [
      { kind: "block", html: "<p>封面</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "sectionBreak", sectionIndex: 1 },
      { kind: "block", html: "<p>正文1</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "block", html: "<p>正文2</p>", height: 20, gapBefore: 0 },
      { kind: "sectionBreak", sectionIndex: 2, breakType: "oddPage" },
      { kind: "block", html: "<p>附录</p>", height: 20, gapBefore: 0 },
    ];
    const result2 = packDocxDocument(items2, 1000, sections);
    expect(result2.pages).toEqual([
      "<p>封面</p>",
      "<p>正文1</p>",
      "<p>正文2</p>",
      "<p>附录</p>",
    ]);
    expect(result2.pageSections).toEqual([0, 1, 1, 2]);
  });

  it("分节标记记录每页所属节索引（非连续分节另起一页并切换节归属）", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>封面</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "sectionBreak", sectionIndex: 1 },
      { kind: "block", html: "<p>正文</p>", height: 20, gapBefore: 0 },
      { kind: "pageBreak" },
      { kind: "sectionBreak", sectionIndex: 2 },
      { kind: "block", html: "<p>附录</p>", height: 20, gapBefore: 0 },
    ];
    const result = packDocxDocument(items, 100);
    expect(result.pages).toEqual(["<p>封面</p>", "<p>正文</p>", "<p>附录</p>"]);
    expect(result.pageSections).toEqual([0, 1, 2]);
  });

  it("连续分节不强制换页，仅让后续页归属新节", () => {
    const items: DocxFlowItem[] = [
      { kind: "block", html: "<p>A</p>", height: 60, gapBefore: 0 },
      { kind: "sectionBreak", sectionIndex: 1 },
      { kind: "block", html: "<p>B</p>", height: 60, gapBefore: 0 },
    ];
    const result = packDocxDocument(items, 100);
    expect(result.pages).toEqual(["<p>A</p>", "<p>B</p>"]);
    expect(result.pageSections).toEqual([0, 1]);
  });

  it("可整页放下的表格保持单块不拆分", () => {
    const table: DocxFlowItem = {
      kind: "table",
      shellHtml: "<table></table>",
      headerHtml: null,
      headerHeight: 0,
      rows: [
        { html: "<tr><td>R1</td></tr>", height: 30 },
        { html: "<tr><td>R2</td></tr>", height: 30 },
      ],
      fullHtml: "<table><tbody><tr><td>R1</td></tr><tr><td>R2</td></tr></tbody></table>",
      fullHeight: 60,
      gapBefore: 0,
    };
    const pages = packDocxFlow([table], 100);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain("R1");
    expect(pages[0]).toContain("R2");
  });
});
