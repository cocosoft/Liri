// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { buildDocxOutline, pickActiveDocxHeading } from "../docxOutline";

describe("buildDocxOutline（DOCX 标题大纲）", () => {
  it("提取 h1–h6 文本与层级，并注入稳定的顺序锚点 id", () => {
    const result = buildDocxOutline(
      "<h1>第一章</h1><p>正文</p><h2>小节 A</h2><h3>细项</h3>",
    );
    expect(result.headings).toEqual([
      { id: "docx-heading-1", level: 1, text: "第一章" },
      { id: "docx-heading-2", level: 2, text: "小节 A" },
      { id: "docx-heading-3", level: 3, text: "细项" },
    ]);
    expect(result.html).toContain('id="docx-heading-1"');
    expect(result.html).toContain('id="docx-heading-3"');
  });

  it("忽略空标题，重复调用输出一致", () => {
    const source = "<h1>  </h1><h2>有效标题</h2>";
    const first = buildDocxOutline(source);
    expect(first.headings).toEqual([
      { id: "docx-heading-1", level: 2, text: "有效标题" },
    ]);
    const second = buildDocxOutline(first.html);
    expect(second.headings).toEqual(first.headings);
    expect(second.html).toBe(first.html);
  });

  it("无标题时保持原文且大纲为空", () => {
    const result = buildDocxOutline("<p>纯正文</p>");
    expect(result.headings).toEqual([]);
    expect(result.html).toContain("<p>纯正文</p>");
  });
});

describe("pickActiveDocxHeading（滚动位置 → 激活标题）", () => {
  const positions = [
    { id: "a", top: -200 },
    { id: "b", top: 40 },
    { id: "c", top: 300 },
  ];

  it("取视口顶部（含偏移）最近滚过的标题", () => {
    expect(pickActiveDocxHeading(positions, 0)).toBe("b");
    expect(pickActiveDocxHeading(positions, 0, 20)).toBe("a");
    expect(pickActiveDocxHeading(positions, 260)).toBe("c");
  });

  it("全部在下方回退首个标题，空列表返回 null", () => {
    expect(
      pickActiveDocxHeading([{ id: "a", top: 200 }, { id: "b", top: 500 }], 0),
    ).toBe("a");
    expect(pickActiveDocxHeading([], 0)).toBeNull();
  });
});
