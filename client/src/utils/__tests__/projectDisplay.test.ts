// P2-3（2026-12-04）回归锁：项目名/摘要展示清洗只影响 UI，不改变真实数据。
import { describe, expect, it } from "vitest";

import {
  sanitizeProjectDisplayName,
  stripMarkdownToPlainText,
} from "../projectDisplay";

describe("sanitizeProjectDisplayName", () => {
  it("去掉标签片段并归一化空白", () => {
    expect(
      sanitizeProjectDisplayName("<system-info> 这是对早期对话历史的压缩摘要"),
    ).toBe("这是对早期对话历史的压缩摘要");
    expect(sanitizeProjectDisplayName("<snip-boundary> 为控制上下文体积")).toBe(
      "为控制上下文体积",
    );
  });

  it("去掉成对与孤立的粗体标记", () => {
    expect(sanitizeProjectDisplayName("**重点** 项目")).toBe("重点 项目");
    expect(sanitizeProjectDisplayName("这是**压缩摘要")).toBe("这是 压缩摘要");
  });

  it("连续重复短句压缩为一份", () => {
    expect(sanitizeProjectDisplayName("请继续 请继续 请继续")).toBe("请继续");
  });

  it("普通项目名保持不变", () => {
    expect(sanitizeProjectDisplayName("Liri 项目 A")).toBe("Liri 项目 A");
  });
});

describe("stripMarkdownToPlainText", () => {
  it("去掉标题、列表、粗体与行内代码", () => {
    const input = "# 标题\n- **第一项**\n- 第二项 `code`";
    expect(stripMarkdownToPlainText(input)).toBe("标题\n第一项\n第二项 code");
  });

  it("把表格转为纯文本并去掉 DSML/HTML 标签", () => {
    const input = '| # | 任务 |\n|---|---|\n| 1 | 做 A |\n<bash"> x';
    expect(stripMarkdownToPlainText(input)).toBe("# 任务\n1 做 A\nx");
  });

  it("连续空行压缩为单个换行", () => {
    expect(stripMarkdownToPlainText("A\n\n\n\nB")).toBe("A\nB");
  });
});
