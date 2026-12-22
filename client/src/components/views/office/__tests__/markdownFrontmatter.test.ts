import { describe, expect, it } from "vitest";
import { parseMarkdownFrontmatter } from "../markdownFrontmatter";

describe("parseMarkdownFrontmatter（Markdown 前置 YAML 字段）", () => {
  it("无 frontmatter 返回原文", () => {
    expect(parseMarkdownFrontmatter("# 标题\n正文")).toEqual({
      fields: null,
      raw: null,
      body: "# 标题\n正文",
    });
  });

  it("解析标量/引号/列表/块标量并剥离块", () => {
    const md = [
      "---",
      'title: "季度报告"',
      "owner: 张三",
      "tags:",
      "  - q4",
      "  - rsi",
      "summary: |",
      "  第一行",
      "  第二行",
      "---",
      "# 正文",
    ].join("\n");
    expect(parseMarkdownFrontmatter(md)).toEqual({
      fields: [
        { key: "title", value: "季度报告" },
        { key: "owner", value: "张三" },
        { key: "tags", value: "- q4\n- rsi" },
        { key: "summary", value: "第一行\n第二行" },
      ],
      raw: null,
      body: "# 正文",
    });
  });

  it("嵌套映射保留多行 YAML 文本", () => {
    const md = [
      "---",
      "meta:",
      "  author: 张三",
      "  version: 2",
      "---",
      "正文",
    ].join("\n");
    expect(parseMarkdownFrontmatter(md).fields).toEqual([
      { key: "meta", value: "author: 张三\nversion: 2" },
    ]);
  });

  it("未闭合块视为普通 Markdown 正文", () => {
    const md = "---\ntitle: 未闭合\n# 正文";
    expect(parseMarkdownFrontmatter(md)).toEqual({
      fields: null,
      raw: null,
      body: md,
    });
  });

  it("非法行返回原文块，空块被剥离不展示", () => {
    const invalid = "---\nnot a mapping line\n---\n# 正文";
    expect(parseMarkdownFrontmatter(invalid)).toEqual({
      fields: null,
      raw: "not a mapping line",
      body: "# 正文",
    });
    expect(parseMarkdownFrontmatter("---\n---\n# 正文")).toEqual({
      fields: null,
      raw: null,
      body: "# 正文",
    });
  });

  it("兼容 BOM、分隔符行尾空白与 `...` 闭合（对齐 dsh）", () => {
    const md = [
      "\uFEFF---  ",
      "title: 带空白",
      "... ",
      "# 正文",
    ].join("\n");
    expect(parseMarkdownFrontmatter(md)).toEqual({
      fields: [{ key: "title", value: "带空白" }],
      raw: null,
      body: "# 正文",
    });
  });
});
