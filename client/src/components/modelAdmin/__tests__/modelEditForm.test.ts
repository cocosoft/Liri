import { describe, expect, it } from "vitest";
import { buildInlineModelUpdate, formatCapabilities } from "../modelEditForm";

describe("modelEditForm — 内联编辑字段序列化", () => {
  it("按 DB capabilities 展示（逗号分隔）", () => {
    expect(formatCapabilities(["tool_use", "vision"])).toBe("tool_use, vision");
    expect(formatCapabilities(undefined)).toBe("");
  });

  it("空能力输入 ⇒ 显式传 []（可清空能力，不再传 undefined）", () => {
    const params = buildInlineModelUpdate("", "");
    expect(params.capabilities).toEqual([]);
    expect(params.maxPixels).toBe(0);
  });

  it("中英文逗号均可分隔并去除空白", () => {
    const params = buildInlineModelUpdate(
      " tool_use， vision , thinking ",
      "2073600",
    );
    expect(params.capabilities).toEqual(["tool_use", "vision", "thinking"]);
    expect(params.maxPixels).toBe(2073600);
  });

  it("非法 maxPixels 回落为 0", () => {
    expect(buildInlineModelUpdate("", "abc").maxPixels).toBe(0);
    expect(buildInlineModelUpdate("", "0").maxPixels).toBe(0);
  });
});
