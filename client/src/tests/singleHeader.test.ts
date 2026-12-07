/**
 * 会话页顶栏作用域（2026-12-07，方案 C）
 *
 * 背景：P2-9（2026-11-05）曾把会话标题 / 轮次 / 导出内联进全局 `Header`，以省掉
 * 第二行 ~56px。实测（1090×569）顶栏作用域混杂：品牌、会话信息、全局动作同处一行，
 * 标题最先被挤压，CWD/导出也不在会话内容的视觉动线上。
 *
 * 本轮裁定（`.trae/specs/session-page-ia-and-sidebar-plan.md`）：
 *  - 全局顶栏只保留品牌 + 全局搜索/帮助/通知；
 *  - 会话标题 / 轮次 / CWD / 导出回到 `ChatPageLayout` 内的 sticky `SessionHeader`；
 *  - 会话级操作（详情 / 复制 ID / 导出）收进 `⋯` 菜单。
 *
 * 手法：源码扫描（同 `navigationBoundary.test.ts` 的既有做法）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf-8");

const headerSrc = read("../components/common/Header.tsx");
const chatLayoutSrc = read("../components/layout/ChatPageLayout.tsx");
const sessionHeaderSrc = read("../components/ChatArea/SessionHeader.tsx");

describe("会话页顶栏作用域（方案 C）", () => {
  it("会话页内只挂载一次 SessionHeader", () => {
    expect(chatLayoutSrc).toContain("<SessionHeader />");
    expect(chatLayoutSrc.match(/<SessionHeader/g)).toHaveLength(1);
  });

  it("全局顶栏不再内联会话信息", () => {
    expect(headerSrc).not.toContain("<SessionHeader");
    expect(headerSrc).not.toContain('pathname === "/chat"');
  });

  it("全局动作仍常驻右侧（搜索 / 帮助 / 通知未被合并掉）", () => {
    expect(headerSrc).toContain("APP_EVENTS.openGlobalSearch");
    expect(headerSrc).toContain('navigate("/help")');
    expect(headerSrc).toContain("openPanel");
  });

  it("SessionHeader 使用独立 header 外壳，不再是 inline 形态", () => {
    expect(sessionHeaderSrc).toContain("<header");
    expect(sessionHeaderSrc).not.toContain("inline = false");
  });

  it("会话级操作收进 ⋯ 菜单", () => {
    expect(sessionHeaderSrc).toContain('t("chat.moreActions")');
    expect(sessionHeaderSrc).toContain('t("chat.viewDetails")');
    expect(sessionHeaderSrc).toContain('t("chat.copySessionId")');
    expect(sessionHeaderSrc).toContain('t("chat.exportAsMarkdown")');
  });
});
