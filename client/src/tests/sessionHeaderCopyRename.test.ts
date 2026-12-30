/**
 * SessionHeader 复制 ID / 重命名失败反馈回归（issue #2443 / #2442）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = readFileSync(
  resolve(process.cwd(), "src/components/ChatArea/SessionHeader.tsx"),
  "utf8",
);

describe("SessionHeader 复制与重命名反馈", () => {
  it("复制 ID 等待剪贴板 Promise 并在失败时 toastError", () => {
    expect(src).toContain("await navigator.clipboard.writeText");
    expect(src).toContain('action: "copySessionId"');
    expect(src).toContain("chat.toastCopyFailed");
  });

  it("重命名等待完成并读取 store error 后 toastError", () => {
    expect(src).toContain(
      "await renameSession(currentSession.id, targetTitle)",
    );
    expect(src).toContain("useSessionStore.getState().error");
    expect(src).toContain('action: "renameSession"');
  });
});
