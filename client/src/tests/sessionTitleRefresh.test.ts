import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildTitleRefreshMaterial,
  resolveTitleRefreshMaterial,
} from "../utils/sessionTitleMaterial";

describe("会话标题重新生成（DSH sessionTitle.refresh 对标，Issue #720）", () => {
  it("Issue #1725 汇总全部用户文本与最新助手文本，忽略工具/空消息与内容块数组", () => {
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "  第一条需求  " },
      { role: "assistant", content: "  初次回复  " },
      { role: "tool", content: "tool output" },
      { role: "assistant", content: [{ value: "最新" }, { value: "回复" }] },
      { role: "assistant", content: "   " },
      { role: "user", content: "第二条用户消息" },
    ];
    expect(buildTitleRefreshMaterial(messages)).toEqual({
      userMessage: "第一条需求\n\n第二条用户消息",
      assistantResponse: "最新回复",
    });
  });

  it("无用户/助手文本时返回空字符串，不抛错", () => {
    expect(buildTitleRefreshMaterial([])).toEqual({
      userMessage: "",
      assistantResponse: "",
    });
    expect(
      buildTitleRefreshMaterial([
        { role: "user", content: "  " },
        { role: "assistant", content: null },
      ])
    ).toEqual({ userMessage: "", assistantResponse: "" });
  });

  it("resolveTitleRefreshMaterial：同会话用本地消息，非当前会话拉取目标消息", async () => {
    const fetchMessages = vi.fn(async () => [
      { role: "user", content: "目标会话用户" },
      { role: "assistant", content: "目标会话助手" },
    ]);
    const same = await resolveTitleRefreshMaterial({
      sessionId: "s1",
      activeSessionId: "s1",
      activeMessages: [{ role: "user", content: "本地" }],
      fetchMessages,
    });
    expect(same).toEqual({ userMessage: "本地", assistantResponse: "" });
    expect(fetchMessages).not.toHaveBeenCalled();

    const other = await resolveTitleRefreshMaterial({
      sessionId: "s2",
      activeSessionId: "s1",
      activeMessages: [{ role: "user", content: "本地" }],
      fetchMessages,
    });
    expect(fetchMessages).toHaveBeenCalledWith("s2");
    expect(other).toEqual({
      userMessage: "目标会话用户",
      assistantResponse: "目标会话助手",
    });
  });

  it("Issue #1735 活跃长会话 hasOlder=true 时拉取全量消息，避免漏掉历史用户提示词", async () => {
    const fetchMessages = vi.fn(async () => [
      { role: "user", content: "很早以前的需求" },
      { role: "assistant", content: "早期回复" },
      { role: "user", content: "最近页需求" },
      { role: "assistant", content: "最新回复" },
    ]);
    const material = await resolveTitleRefreshMaterial({
      sessionId: "s1",
      activeSessionId: "s1",
      activeHasOlder: true,
      activeMessages: [{ role: "user", content: "最近页需求" }],
      fetchMessages,
    });
    expect(fetchMessages).toHaveBeenCalledWith("s1");
    expect(material.userMessage).toBe("很早以前的需求\n\n最近页需求");
    expect(material.assistantResponse).toBe("最新回复");

    const localFetch = vi.fn(async () => []);
    const local = await resolveTitleRefreshMaterial({
      sessionId: "s1",
      activeSessionId: "s1",
      activeHasOlder: false,
      activeMessages: [{ role: "user", content: "本地" }],
      fetchMessages: localFetch,
    });
    expect(local.userMessage).toBe("本地");
    expect(localFetch).not.toHaveBeenCalled();
  });

  it("客户端接线：endpoint/service/面板入口齐备", () => {
    const endpoints = readFileSync(
      resolve(process.cwd(), "src/services/endpoints.ts"),
      "utf8"
    );
    expect(endpoints).toContain("generateTitle:");
    const service = readFileSync(
      resolve(process.cwd(), "src/services/sessionService.ts"),
      "utf8"
    );
    expect(service).toContain("generateTitle:");
    const panel = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/SessionOrganizationPanel.tsx"),
      "utf8"
    );
    expect(panel).toContain('data-testid="regenerate-title-button"');
    expect(panel).toContain("resolveTitleRefreshMaterial(");
    expect(panel).toContain("activeHasOlder");
    expect(panel).toContain("sessionService.getMessages");
    expect(panel).toContain("sessionService.generateTitle(");
  });
});
