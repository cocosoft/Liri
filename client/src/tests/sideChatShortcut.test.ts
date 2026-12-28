import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isSideChatShortcut } from "../utils/sideChatShortcut";

describe("sidechat 快捷键（DSH sidechat.new 对标）", () => {
  it("Ctrl+Alt+S 与 Meta+Alt+S 命中；带 Shift/其他键/缺少修饰键不命中", () => {
    expect(isSideChatShortcut({ ctrlKey: true, altKey: true, key: "s" })).toBe(
      true
    );
    expect(isSideChatShortcut({ metaKey: true, altKey: true, key: "S" })).toBe(
      true
    );
    expect(
      isSideChatShortcut({ ctrlKey: true, altKey: true, shiftKey: true, key: "s" })
    ).toBe(false);
    expect(isSideChatShortcut({ ctrlKey: true, altKey: true, key: "x" })).toBe(
      false
    );
    expect(isSideChatShortcut({ ctrlKey: true, altKey: false, key: "s" })).toBe(
      false
    );
  });

  it("ChatArea 挂载 useSideChatShortcut；/side 描述包含快捷键提示", () => {
    const chatArea = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/ChatArea.tsx"),
      "utf8"
    );
    expect(chatArea).toContain("useSideChatShortcut()");
    const zh = readFileSync(
      resolve(process.cwd(), "src/i18n/locales/zh/workspace.ts"),
      "utf8"
    );
    expect(zh).toContain("Ctrl+Alt+S");
  });
});
