import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("侧栏内联重命名失败错误反馈（Issue #1768）", () => {
  it("handleRenameBlur 完成重命名后读取 error 并 toastError", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("renameSession(targetId, title).then");
    expect(src).toContain("useSessionStore.getState().error");
    expect(src).toContain("toastError(new Error(renameError");
  });
});
