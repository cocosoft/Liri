import { describe, expect, it } from "vitest";
import { formatTurnMetadataSummary } from "../utils/turnMetadata";

describe("turn 元数据摘要展示", () => {
  it("按非零字段生成展示片段", () => {
    expect(
      formatTurnMetadataSummary({
        files: ["a.ts", "b.ts"],
        agents: ["agent_task"],
        attachments: ["report.pdf"],
        mcpTools: ["mcp__x"],
        webSearches: 2,
        toolCount: 7,
      }),
    ).toEqual([
      "工具 7",
      "文件 2",
      "子代理 1",
      "MCP 1",
      "搜索 2",
      "附件 1",
    ]);
  });

  it("空/缺失元数据返回空数组，零值省略", () => {
    expect(formatTurnMetadataSummary(null)).toEqual([]);
    expect(
      formatTurnMetadataSummary({
        files: [],
        agents: [],
        attachments: [],
        mcpTools: [],
        webSearches: 0,
        toolCount: 0,
      }),
    ).toEqual([]);
  });
});
