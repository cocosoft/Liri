import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("侧栏菜单导出/复制失败提示（Issue #1797）", () => {
  it("菜单动作失败 toastError，复制 ID 处理 Promise", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/sessionSidebarMenuActions.ts"
      ),
      "utf8"
    );
    expect(src).toContain("toastError");
    expect(src).toContain('t("chat.exportFailed")');
    expect(src).toContain('t("chat.toastCopyFailed")');
    expect(src).toContain("navigator.clipboard.writeText(sessionId).catch");
  });
});
