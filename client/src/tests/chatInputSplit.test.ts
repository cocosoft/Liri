/**
 * ChatInput 结构拆分约束（R04-001 体量门禁）
 *
 * 背景：ChatInput.tsx 曾单文件 2002 行（超 R04-001 2000 行上限，lint:size exit 1），
 * 同时逻辑（附件上传/发送编排）与展示（工具栏/覆盖层/附件区）混在一起。
 * 本测试锁住拆分后的边界，防止单文件再次膨胀。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const CHAT_AREA = resolve(__dirname, "../components/ChatArea");
const read = (name: string): string =>
  readFileSync(resolve(CHAT_AREA, name), "utf-8");

describe("ChatInput 结构拆分", () => {
  it("ChatInput.tsx 不超过 800 行，且拆出逻辑 hook 与展示组件", () => {
    const src = read("ChatInput.tsx");
    expect(src.split("\n").length).toBeLessThanOrEqual(800);
    expect(src).toContain("useChatInputAttachments");
    expect(src).toContain("useChatInputSubmit");
    expect(src).toContain("ChatInputToolbar");
  });

  it("附件/提交/工具栏/覆盖层拆分文件均存在", () => {
    for (const name of [
      "useChatInputAttachments.ts",
      "useChatInputSubmit.ts",
      "ChatInputToolbar.tsx",
      "ChatInputAttachments.tsx",
      "ChatInputOverlays.tsx",
    ]) {
      expect(existsSync(resolve(CHAT_AREA, name)), `${name} 缺失`).toBe(true);
    }
  });
});
