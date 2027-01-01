import { describe, expect, it, vi } from "vitest";
import {
  buildMessageSearchIndex,
  findMatchingMessageIds,
} from "../messageSearchIndex";

describe("messageSearchIndex（页内搜索预计算）", () => {
  const messages = [
    { id: "m1", content: "Alpha Beta" },
    { id: "m2", content: "gamma" },
    { id: "m3", content: "beta gamma" },
  ];

  it("索引仅在构建时读取每条消息一次，查询大小写不敏感/忽略首尾空白", () => {
    const getText = vi.fn((m: { id: string; content: string }) => m.content);
    const index = buildMessageSearchIndex(messages, getText);
    expect(getText).toHaveBeenCalledTimes(3);
    expect(findMatchingMessageIds(messages, index, "  BETA ")).toEqual([
      "m1",
      "m3",
    ]);
    expect(findMatchingMessageIds(messages, index, "gamma")).toEqual([
      "m2",
      "m3",
    ]);
    expect(findMatchingMessageIds(messages, index, "   ")).toEqual([]);
    expect(getText).toHaveBeenCalledTimes(3);
  });
});
