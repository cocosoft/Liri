// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import {
  parseMarkdownHeadings,
  pickActiveMarkdownHeading,
} from "../markdownOutline";

describe("parseMarkdownHeadings（Markdown 文档大纲）", () => {
  it("提取 ATX 标题层级与连续序号，去除行内 Markdown 标记", () => {
    const headings = parseMarkdownHeadings(
      "# 一级标题\n正文\n## **二级** `标题`\n### [链接](https://a.test)\n",
    );
    expect(headings).toEqual([
      { index: 0, level: 1, text: "一级标题" },
      { index: 1, level: 2, text: "二级 标题" },
      { index: 2, level: 3, text: "链接" },
    ]);
  });

  it("忽略围栏代码块中的 # 行，闭合围栏后恢复识别", () => {
    const md = [
      "# 真标题",
      "```md",
      "# 代码块里的假标题",
      "```",
      "## 第二个标题",
      "~~~",
      "### 另一个假标题",
      "~~~",
      "#### 尾部闭合 ####",
    ].join("\n");
    expect(parseMarkdownHeadings(md).map((h) => h.text)).toEqual([
      "真标题",
      "第二个标题",
      "尾部闭合",
    ]);
  });

  it("忽略无空格的 # 行与空标题", () => {
    expect(parseMarkdownHeadings("#没有空格\n#   \n")).toEqual([]);
  });
});

describe("pickActiveMarkdownHeading（Markdown 大纲滚动高亮）", () => {
  it("取视口顶部阈值内最后一个标题，全部在下方时回退第一个", () => {
    expect(pickActiveMarkdownHeading([], 0)).toBeNull();
    expect(pickActiveMarkdownHeading([200, 400], 0)).toBe(0);
    expect(pickActiveMarkdownHeading([-100, 30, 300], 0)).toBe(1);
    expect(pickActiveMarkdownHeading([-500, -40, 90], 0, 64)).toBe(1);
    expect(pickActiveMarkdownHeading([-80, -10, 20], 0, 64)).toBe(2);
  });
});
