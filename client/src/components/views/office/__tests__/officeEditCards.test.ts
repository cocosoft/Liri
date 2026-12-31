/**
 * officeEditCards — 从助手消息工具块提取 office:edit 改动卡片（阶段 2，2026-12-25）
 */
import { describe, expect, it } from "vitest";
import type { Message } from "../../../../types";
import { extractOfficeEditCards } from "../officeEditCards";

function messageWithBlocks(
  blocks: Message["blocks"],
  tool_calls?: Message["tool_calls"],
): Pick<Message, "blocks" | "tool_calls"> {
  return { blocks, tool_calls };
}

describe("extractOfficeEditCards", () => {
  it("解析成功结果：文件/保存模式/差异摘要/引用", () => {
    const result = {
      success: true,
      sourcePath: "/docs/原稿.docx",
      file: "/docs/周报.docx",
      filePath: "/docs/周报.docx",
      op: "set",
      saveMode: "overwrite",
      overwritten: true,
      changeSummary: {
        mode: "text",
        changed: true,
        summary: "文本级变更：+1 行 / -1 行",
        beforeBytes: 100,
        afterBytes: 120,
        addedCount: 1,
        removedCount: 1,
        additions: ["新标题"],
        removals: ["旧标题"],
        note: "近似区间",
      },
      diffRef: "h-1",
      reference: "[[office:周报.docx#docx:paragraph=2]]",
    };
    const cards = extractOfficeEditCards(
      messageWithBlocks([
        {
          id: "b-1",
          type: "tool_call",
          content: "",
          toolCall: {
            id: "call-1",
            name: "office:edit",
            arguments: {},
            status: "completed",
            result: JSON.stringify(result),
          },
        },
      ]),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: "call-1",
      file: "/docs/周报.docx",
      fileName: "周报.docx",
      op: "set",
      saveMode: "overwrite",
      overwritten: true,
      changeSummary: {
        mode: "text",
        changed: true,
        additions: ["新标题"],
        removals: ["旧标题"],
        note: "近似区间",
      },
      diffRef: "h-1",
      reference: "[[office:周报.docx#docx:paragraph=2]]",
    });
  });

  it("草稿模式：投影 draft/session/revision 字段", () => {
    const cards = extractOfficeEditCards(
      messageWithBlocks([
        {
          id: "b-draft",
          type: "tool_call",
          content: "",
          toolCall: {
            id: "call-draft",
            name: "office:edit",
            arguments: {},
            status: "completed",
            result: JSON.stringify({
              success: true,
              file: "/docs/周报.docx",
              filePath: "/output/.office-drafts/sess/周报.docx",
              op: "set",
              saveMode: "draft",
              overwritten: false,
              editSessionId: "sess-1",
              revision: 2,
              changeSummary: {
                mode: "text",
                changed: true,
                summary: "文本级变更：+1 行",
                additions: ["新内容"],
              },
            }),
          },
        },
      ]),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      fileName: "周报.docx",
      saveMode: "draft",
      overwritten: false,
      editSessionId: "sess-1",
      revision: 2,
    });
  });

  it("coarse 摘要 / copy 模式 / 无 additions 正常投影", () => {
    const cards = extractOfficeEditCards(
      messageWithBlocks([
        {
          id: "b-2",
          type: "tool_call",
          content: "",
          toolCall: {
            id: "call-2",
            name: "office:edit",
            arguments: {},
            status: "completed",
            result: JSON.stringify({
              success: true,
              filePath: "/docs/a.xlsx",
              op: "set",
              saveMode: "copy",
              changeSummary: {
                mode: "coarse",
                changed: true,
                summary: "文件元数据摘要（coarse）",
              },
            }),
          },
        },
      ]),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      fileName: "a.xlsx",
      saveMode: "copy",
      overwritten: false,
      changeSummary: { mode: "coarse" },
    });
    expect(cards[0]!.changeSummary.addedCount).toBeUndefined();
    expect(cards[0]!.changeSummary.additions).toBeUndefined();
  });

  it("忽略非 office:edit、失败结果、非法 JSON，并按 id 去重", () => {
    const successResult = JSON.stringify({
      success: true,
      file: "/docs/a.docx",
      op: "set",
      changeSummary: { mode: "text", changed: true, summary: "ok" },
    });
    const toolCall = {
      id: "call-dup",
      name: "office:edit",
      arguments: {},
      status: "completed",
      result: successResult,
    };
    const cards = extractOfficeEditCards(
      messageWithBlocks(
        [
          {
            id: "b-other",
            type: "tool_call",
            content: "",
            toolCall: { id: "call-other", name: "bash", arguments: {}, result: "{}" },
          },
          {
            id: "b-fail",
            type: "tool_call",
            content: "",
            toolCall: {
              id: "call-fail",
              name: "office:edit",
              arguments: {},
              result: JSON.stringify({ success: false, error: "x" }),
            },
          },
          {
            id: "b-bad",
            type: "tool_call",
            content: "",
            toolCall: {
              id: "call-bad",
              name: "office:edit",
              arguments: {},
              result: "不是 JSON",
            },
          },
          {
            id: "b-dup",
            type: "tool_call",
            content: "",
            toolCall,
          },
        ],
        [toolCall],
      ),
    );
    expect(cards.map((card) => card.id)).toEqual(["call-dup"]);
  });
});
