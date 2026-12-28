import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("会话标题栏导出失败提示（Issue #1798）", () => {
  it("SessionHeader 导出失败使用 toastError 与 chat.exportFailed", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/SessionHeader.tsx"),
      "utf8"
    );
    expect(src).toContain("toastError");
    expect(src).toContain('t("chat.exportFailed")');
    const count = src.split('toastError(new Error(message))').length - 1;
    expect(count).toBeGreaterThanOrEqual(3);
  });
});
