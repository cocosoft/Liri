import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("侧栏置顶/批量分区失败提示（Issue #1787）", () => {
  it("handlePinSession 与 handleBatchSetSection 失败时调用 toastError", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain('t("chat.pinFailed")');
    expect(src).toContain('t("chat.updateSectionFailed")');
    expect(src).toContain("toastError(new Error(message))");
  });
});
