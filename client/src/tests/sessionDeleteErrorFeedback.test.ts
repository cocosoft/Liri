import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("侧栏单删失败错误反馈（Issue #1764）", () => {
  it("handleConfirmDelete 等待 deleteSession 并把 error 以 toastError 展示", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("const handleConfirmDelete = async () =>");
    expect(src).toContain("await deleteSession(target)");
    expect(src).toContain("useSessionStore.getState().error");
    expect(src).toContain("toastError(new Error(deleteError");
    expect(src).toContain("onConfirmDelete={() => void handleConfirmDelete()}");
  });
});
