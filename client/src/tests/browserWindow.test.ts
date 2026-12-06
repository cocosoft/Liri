/**
 * 独立浏览器窗口（2026-12-06）：地址归一化 / 注入载荷 / 输入框桥（纯函数，无 Tauri 依赖）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_READ_MAX_CHARS,
  buildComposerPayload,
  normalizeBrowserInput,
  type PageContent,
} from "@/lib/browserWindow";
import {
  insertComposerText,
  registerComposerInsert,
  resetComposerBridge,
} from "@/lib/composerBridge";

describe("normalizeBrowserInput", () => {
  it("缺协议补 https", () => {
    expect(normalizeBrowserInput("example.com")).toBe("https://example.com/");
  });

  it("保留 http 协议与路径", () => {
    expect(normalizeBrowserInput("http://127.0.0.1:1420/chat")).toBe(
      "http://127.0.0.1:1420/chat",
    );
  });

  it("拒绝空串与非 http(s) 协议", () => {
    expect(normalizeBrowserInput("   ")).toBeNull();
    expect(normalizeBrowserInput("file:///C:/Windows/win.ini")).toBeNull();
    expect(normalizeBrowserInput("mailto:a@b.com")).toBeNull();
  });
});

describe("buildComposerPayload", () => {
  const page: PageContent = {
    title: "Example Domain",
    url: "https://example.com/",
    text: "示例正文",
    truncated: false,
  };

  it("包含来源标题 / URL / 正文", () => {
    const payload = buildComposerPayload(page);
    expect(payload).toContain("> 来源：Example Domain (https://example.com/)");
    expect(payload).toContain("示例正文");
  });

  it("截断时显式标注上限", () => {
    const payload = buildComposerPayload({ ...page, truncated: true });
    expect(payload).toContain(
      BROWSER_READ_MAX_CHARS.toLocaleString(),
    );
  });

  it("标题为空时回退为 URL", () => {
    const payload = buildComposerPayload({ ...page, title: "  " });
    expect(payload).toContain("> 来源：https://example.com/");
  });
});

describe("composerBridge", () => {
  beforeEach(() => {
    resetComposerBridge();
  });

  it("已挂载 ⇒ 直接插入并返回 true", () => {
    const fn = vi.fn();
    registerComposerInsert(fn);
    expect(insertComposerText("正文")).toBe(true);
    expect(fn).toHaveBeenCalledWith("正文");
  });

  it("未挂载 ⇒ 暂存并在注册时消费", () => {
    expect(insertComposerText("暂存正文")).toBe(false);
    const fn = vi.fn();
    registerComposerInsert(fn);
    expect(fn).toHaveBeenCalledWith("暂存正文");
  });

  it("注销后不再接收插入", () => {
    const fn = vi.fn();
    const dispose = registerComposerInsert(fn);
    dispose();
    expect(insertComposerText("正文")).toBe(false);
    expect(fn).not.toHaveBeenCalled();
  });
});
