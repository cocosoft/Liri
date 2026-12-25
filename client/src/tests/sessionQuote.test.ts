import { describe, expect, it } from "vitest";
import { formatSessionSelectionQuote } from "../utils/sessionQuote";

describe("会话文本选段引用", () => {
  it("多行文本转为 Markdown blockquote 并保留空行/代码围栏", () => {
    const quote = formatSessionSelectionQuote(
      "\n第一行\n\n```ts\nconst a = 1;\n```\n",
    );
    expect(quote).toBe(
      "> 第一行\n>\n> ```ts\n> const a = 1;\n> ```\n\n",
    );
  });

  it("空白选区返回空串；Windows 换行归一", () => {
    expect(formatSessionSelectionQuote("")).toBe("");
    expect(formatSessionSelectionQuote(" \n\t\n")).toBe("");
    expect(formatSessionSelectionQuote("a\r\nb\rc")).toBe("> a\n> b\n> c\n\n");
  });
});
