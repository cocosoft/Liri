import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildTitleRefreshMaterial } from "../utils/sessionTitleMaterial";

describe("会话标题重新生成（DSH sessionTitle.refresh 对标，Issue #720）", () => {
  it("取首条用户文本与最新助手文本，忽略工具/空消息与内容块数组", () => {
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
      userMessage: "第一条需求",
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
    expect(panel).toContain("buildTitleRefreshMaterial(");
    expect(panel).toContain("sessionService.generateTitle(");
  });
});
