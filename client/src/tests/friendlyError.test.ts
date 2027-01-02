import { describe, expect, test } from "vitest";
import { friendlyErrorSummary } from "../utils/friendlyError";

describe("friendlyError 业务文案透传", () => {
  test("后端可读中文业务文案不再退化为「操作异常」", () => {
    expect(friendlyErrorSummary(new Error("读取会话输入队列失败"))).toBe(
      "读取会话输入队列失败",
    );
  });

  test("含技术异常/错误码的文案仍兜底", () => {
    expect(
      friendlyErrorSummary(new Error("TypeError: 无法读取 undefined 的属性")),
    ).not.toContain("TypeError");
  });
});
