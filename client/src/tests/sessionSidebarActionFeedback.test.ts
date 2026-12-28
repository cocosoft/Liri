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

  it("Issue #1792 归档加载失败展示错误态并可重试", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("archivedError");
    expect(src).toContain("setArchivedRefreshNonce((value) => value + 1)");
    expect(src).toContain('filterTab === "archived" && archivedError');
  });

  it("Issue #1794 内容搜索失败降级时展示提示", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("contentSearchError");
    expect(src).toContain('t("chat.searchMessagesFailed")');
    expect(src).toContain("session-search-content-error");
  });
});
