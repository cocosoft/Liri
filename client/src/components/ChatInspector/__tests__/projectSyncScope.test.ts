/**
 * #2739：项目文件同步仅在面板打开且位于 files Tab 时随会话/流状态触发，
 * 不随 messageCount 每条消息全量刷新（长会话流式期间请求放大回归）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = readFileSync(resolve(__dirname, "../ChatInspector.tsx"), "utf-8");

describe("#2739 ChatInspector 项目文件同步作用域", () => {
  it("effect 仅在 projectId + isOpen + files Tab 时触发且依赖不含 messageCount", () => {
    const start = src.indexOf("if (!projectId || !isOpen || activeTab !== \"files\")");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("syncProjectFiles", start);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end + 200);
    expect(block).toContain("void syncProjectFiles(projectId)");
    expect(block).not.toContain("messageCount");
  });
});
