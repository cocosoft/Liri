import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildSideChatParentQuote,
  MAX_SIDE_CHAT_PARENT_QUOTE_CHARS,
} from "../utils/sideChatParentQuote";
import {
  insertComposerText,
  registerComposerInsert,
  resetComposerBridge,
} from "../lib/composerBridge";

describe("buildSideChatParentQuote（Issue #75）", () => {
  it("格式化为引用块，空内容返回空串", () => {
    expect(buildSideChatParentQuote("结论第一行\n第二行")).toBe(
      "> 结论第一行\n> 第二行\n\n"
    );
    expect(buildSideChatParentQuote("   \n\t ")).toBe("");
  });

  it("超长回复截断并标注省略号", () => {
    const long = "字".repeat(MAX_SIDE_CHAT_PARENT_QUOTE_CHARS + 10);
    const quote = buildSideChatParentQuote(long);
    expect(quote).toContain("…");
    expect(quote.length).toBeLessThan(long.length + 20);
    expect(quote).toContain("> ");
  });
});

describe("composerBridge 按 session 暂存（Issue #75）", () => {
  beforeEach(() => {
    resetComposerBridge();
  });

  it("目标会话未挂载 ⇒ 暂存；挂载目标会话时消费，不误投当前旧会话", () => {
    const oldFn = vi.fn();
    registerComposerInsert(oldFn, "child");
    expect(insertComposerText("引用块", "parent")).toBe(false);
    expect(oldFn).not.toHaveBeenCalled();

    const parentFn = vi.fn();
    registerComposerInsert(parentFn, "parent");
    expect(parentFn).toHaveBeenCalledWith("引用块");
    expect(oldFn).not.toHaveBeenCalled();
  });

  it("目标会话已挂载 ⇒ 直接插入并返回 true；无目标保持原全局语义", () => {
    const parentFn = vi.fn();
    registerComposerInsert(parentFn, "parent");
    expect(insertComposerText("正文", "parent")).toBe(true);
    expect(parentFn).toHaveBeenCalledWith("正文");

    resetComposerBridge();
    const globalFn = vi.fn();
    registerComposerInsert(globalFn);
    expect(insertComposerText("全局")).toBe(true);
    expect(globalFn).toHaveBeenCalledWith("全局");
  });
});

describe("ChatMessage sidechat 引用接线（Issue #75）", () => {
  it("包含引用 helper 与按父会话插入调用", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/ChatMessage.tsx"),
      "utf8"
    );
    expect(src).toContain("buildSideChatParentQuote(");
    expect(src).toContain("insertComposerText(quote, sideChatParentId)");
    expect(src).toContain('data-testid="quote-to-parent-button"');
  });
});
