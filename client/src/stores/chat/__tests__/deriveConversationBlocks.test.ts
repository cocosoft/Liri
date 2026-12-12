// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { describe, expect, it, beforeEach } from "vitest";
import type { LiriEvent } from "@/types";
import { AWAITING_APPROVAL_NOTICE } from "@shared/types";
import { clearToolResultCache } from "../chat-message-shared";
import {
  deriveConversationBlocks,
  IncrementalDeriver,
} from "../deriveConversationBlocks";

const SID = "sid-test";

function ev(
  seq: number,
  type: LiriEvent["type"],
  data: Record<string, unknown> = {},
  time = 1000 + seq,
): LiriEvent {
  return {
    type,
    seq,
    time,
    sessionId: SID,
    data: data as never,
  };
}

// 清理工具结果缓存，避免测试间互相污染
beforeEach(() => {
  clearToolResultCache();
});

describe("deriveConversationBlocks — M2-1 纯函数", () => {
  it("空 events → 空 messages", () => {
    const msgs = deriveConversationBlocks([]);
    expect(msgs).toEqual([]);
  });

  it("单轮：user + assistant/text → 2 条消息", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "你好" }),
      ev(3, "assistant/text", { content: "你好！" }),
      ev(4, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].content).toBe("你好");
    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].content).toBe("你好！");
    // assistant 有一个 text block
    const textBlocks = msgs[1].blocks!.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0].content).toBe("你好！");
  });

  it("thinking 与 text 天然隔离（不同 block）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "问题" }),
      ev(3, "assistant/thinking", { content: "思考中..." }),
      ev(4, "assistant/text", { content: "回复正文" }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(2);
    const assistant = msgs[1];
    expect(assistant.role).toBe("assistant");
    // thinking block
    const thinkBlocks = assistant.blocks!.filter((b) => b.type === "thinking");
    expect(thinkBlocks).toHaveLength(1);
    expect(thinkBlocks[0].content).toBe("思考中...");
    // text block（不含 thinking 内容）
    const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0].content).toBe("回复正文");
    // content 字段仅累积 text（不含 thinking）
    expect(assistant.content).toBe("回复正文");
  });

  // 2026-08-31 think/response 标签兜底：存量事件日志的 assistant/text delta
  // 可能含协议标签（后端擦洗上线前的脏数据），派生层须经 createThinkExtractor 拦截
  describe("assistant/text 含 think/response 标签（存量脏数据兜底）", () => {
    it("单 delta 完整标签：<think>…</think><response>正文</response> → thinking 块 + 纯正文", () => {
      const events: LiriEvent[] = [
        ev(1, "turn/start", { turn: 1 }),
        ev(2, "user/message", { content: "annotations是啥?" }),
        ev(3, "assistant/text", {
          content:
            "<think>用户问annotations是啥，先解释概念。</think><response>annotations 是注解。</response>",
        }),
        ev(4, "turn/end", { turn: 1 }),
      ];
      const msgs = deriveConversationBlocks(events);
      const assistant = msgs[1];
      const allContent = assistant.blocks!.map((b) => b.content).join("\n");
      // 任何 block 中都不应残留标签本身
      expect(allContent).not.toContain("<think>");
      expect(allContent).not.toContain("</think>");
      expect(allContent).not.toContain("<response>");
      expect(allContent).not.toContain("</response>");
      // think 内容 → thinking 块
      const thinkBlocks = assistant.blocks!.filter(
        (b) => b.type === "thinking",
      );
      expect(thinkBlocks).toHaveLength(1);
      expect(thinkBlocks[0].content).toBe(
        "用户问annotations是啥，先解释概念。",
      );
      // response 内容 → 纯正文 text 块
      const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
      expect(textBlocks).toHaveLength(1);
      expect(textBlocks[0].content).toBe("annotations 是注解。");
      // content 字段只累积可见正文
      expect(assistant.content).toBe("annotations 是注解。");
    });

    it("跨 delta 分裂：标签完整、内容与闭合标签分片到达 → 正确归块", () => {
      const events: LiriEvent[] = [
        ev(1, "turn/start", { turn: 1 }),
        ev(2, "user/message", { content: "问题" }),
        ev(3, "assistant/text", { content: "<think>思考前半" }),
        ev(4, "assistant/text", { content: "后半</think><response>" }),
        ev(5, "assistant/text", { content: "正文第一段。" }),
        ev(6, "assistant/text", { content: "正文第二段。</response>" }),
        ev(7, "turn/end", { turn: 1 }),
      ];
      const msgs = deriveConversationBlocks(events);
      const assistant = msgs[1];
      const allContent = assistant.blocks!.map((b) => b.content).join("\n");
      expect(allContent).not.toContain("<think>");
      expect(allContent).not.toContain("</think>");
      expect(allContent).not.toContain("<response>");
      const thinkBlocks = assistant.blocks!.filter(
        (b) => b.type === "thinking",
      );
      expect(thinkBlocks).toHaveLength(1);
      expect(thinkBlocks[0].content).toBe("思考前半后半");
      const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
      expect(textBlocks).toHaveLength(1);
      expect(textBlocks[0].content).toBe("正文第一段。正文第二段。");
      expect(assistant.content).toBe("正文第一段。正文第二段。");
    });

    it("未闭合的 <think> 短内容（流中断存量）→ 按防误杀契约保留原文为 text", () => {
      // 契约（tests/think-extractor.test.ts）：<think> 后 MAX_PENDING_CHARS(300)
      // 字符内无闭合 → 视为讲解性正文，标签按原文保留，不进 thinking 块。
      // 真实"流中断半截标签"由后端 StreamingThinkScrubber 在源头擦除（新数据），
      // 存量短残留在此按正文显示属可接受降级。
      const events: LiriEvent[] = [
        ev(1, "turn/start", { turn: 1 }),
        ev(2, "user/message", { content: "问题" }),
        ev(3, "assistant/text", { content: "<think>被打断的思考" }),
        ev(4, "turn/end", { turn: 1 }),
      ];
      const msgs = deriveConversationBlocks(events);
      const assistant = msgs[1];
      const thinkBlocks = assistant.blocks!.filter(
        (b) => b.type === "thinking",
      );
      expect(thinkBlocks).toHaveLength(0);
      const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
      expect(textBlocks).toHaveLength(1);
      expect(textBlocks[0].content).toContain("被打断的思考");
    });

    it("普通正文无标签 → 行为不变（不引入回归）", () => {
      const events: LiriEvent[] = [
        ev(1, "turn/start", { turn: 1 }),
        ev(2, "user/message", { content: "你好" }),
        ev(3, "assistant/text", { content: "你好！" }),
        ev(4, "assistant/text", { content: "有什么可以帮你？" }),
        ev(5, "turn/end", { turn: 1 }),
      ];
      const msgs = deriveConversationBlocks(events);
      const assistant = msgs[1];
      const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
      expect(textBlocks).toHaveLength(1);
      expect(textBlocks[0].content).toBe("你好！有什么可以帮你？");
      expect(assistant.content).toBe("你好！有什么可以帮你？");
    });
  });

  it("tool_call + tool/result 按 callSeq 配对", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "读文件" }),
      ev(3, "assistant/tool_call", {
        toolCallId: "tc-1",
        name: "read",
        args: { path: "/tmp/a.txt" },
      }),
      ev(4, "tool/result", {
        callSeq: 3,
        toolCallId: "tc-1",
        result: "文件内容",
        isError: false,
      }),
      ev(5, "assistant/text", { content: "文件内容是..." }),
      ev(6, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const assistant = msgs[1];
    const toolCallBlock = assistant.blocks!.find((b) => b.type === "tool_call");
    expect(toolCallBlock).toBeDefined();
    expect(toolCallBlock!.toolCall?.id).toBe("tc-1");
    expect(toolCallBlock!.toolCall?.result).toBe("文件内容");
    expect(toolCallBlock!.toolCall?.status).toBe("completed");
  });

  it("tool/result isError=true → status='failed'", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/tool_call", {
        toolCallId: "tc-2",
        name: "bash",
        args: { cmd: "exit 1" },
      }),
      ev(3, "tool/result", {
        callSeq: 2,
        toolCallId: "tc-2",
        result: "失败",
        isError: true,
      }),
      ev(4, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const toolCallBlock = msgs[0].blocks!.find((b) => b.type === "tool_call");
    expect(toolCallBlock!.toolCall?.status).toBe("failed");
  });

  it("assistant/status 透传结构化字段 + 过滤内部过渡状态", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/status", {
        content: "正在执行任务...",
        toolCallId: "tc-9",
      }),
      ev(3, "assistant/status", {
        content: "AI is thinking...",
        statusType: "ai_thinking",
      }),
      ev(4, "assistant/status", {
        content: "上下文水位: 92% (118K/128K) | severity:compact | ratio:0.920",
        statusType: "watermark",
        watermark: { pct: 92, severity: "compact" },
      }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const statusBlocks = msgs[0].blocks!.filter((b) => b.type === "status");
    // "AI is thinking..."（statusType=ai_thinking）为内部过渡状态 → 被过滤
    expect(statusBlocks).toHaveLength(2);
    expect(statusBlocks[0].toolCallId).toBe("tc-9");
    expect(statusBlocks[1].status).toBe("watermark");
    expect(statusBlocks[1].watermark).toEqual({ pct: 92, severity: "compact" });
  });

  it("多轮对话：turn/start 边界正确分隔", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "第一问" }),
      ev(3, "assistant/text", { content: "第一答" }),
      ev(4, "turn/end", { turn: 1 }),
      ev(5, "turn/start", { turn: 2 }),
      ev(6, "user/message", { content: "第二问" }),
      ev(7, "assistant/text", { content: "第二答" }),
      ev(8, "turn/end", { turn: 2 }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(4);
    expect(msgs[0].content).toBe("第一问");
    expect(msgs[1].content).toBe("第一答");
    expect(msgs[2].content).toBe("第二问");
    expect(msgs[3].content).toBe("第二答");
  });

  it("context/compaction 不混入 text/thinking blocks", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "回复前半" }),
      ev(3, "context/compaction", { phase: "compacting" }),
      ev(4, "assistant/text", { content: "回复后半" }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const assistant = msgs[0];
    // text blocks 不含 compaction 内容
    const textBlocks = assistant.blocks!.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(2);
    expect(textBlocks[0].content).toBe("回复前半");
    expect(textBlocks[1].content).toBe("回复后半");
    // status block（compaction）
    const statusBlocks = assistant.blocks!.filter((b) => b.type === "status");
    expect(statusBlocks).toHaveLength(1);
    expect(statusBlocks[0].status).toBe("compaction");
    expect(statusBlocks[0].phase).toBe("compacting");
  });

  it("context/compaction phase=done 不生成 status block", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "回复" }),
      ev(3, "context/compaction", { phase: "done" }),
      ev(4, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const statusBlocks = msgs[0].blocks!.filter((b) => b.type === "status");
    expect(statusBlocks).toHaveLength(0);
  });

  it("未知事件 type 被跳过（向前兼容）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "hi" }),
      ev(3, "assistant/text", { content: "hello" }),
      // 未知 type（ignorable）
      {
        type: "system/error" as never,
        seq: 4,
        time: 1004,
        sessionId: SID,
        data: { module: "x", error: "y" } as never,
      },
      ev(5, "metric/timing", { ttft: 1.2 }),
      ev(6, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[1].role).toBe("assistant");
  });

  it("纯函数验证：相同 events 重放，输出 100% 相同（排除 id 时间戳）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "问题" }),
      ev(3, "assistant/thinking", { content: "思考" }),
      ev(4, "assistant/text", { content: "回答" }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const a = deriveConversationBlocks(events);
    const b = deriveConversationBlocks(events);
    // 结构相同（id 是随机的，比较结构）
    expect(a.length).toBe(b.length);
    expect(a[0].role).toBe(b[0].role);
    expect(a[0].content).toBe(b[0].content);
    expect(a[1].content).toBe(b[1].content);
    expect(a[1].blocks!.length).toBe(b[1].blocks!.length);
    expect(a[1].blocks!.map((b) => b.type)).toEqual(
      b[1].blocks!.map((b) => b.type),
    );
    expect(a[1].blocks!.map((b) => b.content)).toEqual(
      b[1].blocks!.map((b) => b.content),
    );
  });

  it("连续 assistant 事件合并为一条消息（同 turn 内）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/thinking", { content: "思路1" }),
      ev(3, "assistant/text", { content: "段1" }),
      ev(4, "assistant/text", { content: "段2" }),
      ev(5, "assistant/thinking", { content: "思路2" }),
      ev(6, "assistant/text", { content: "段3" }),
      ev(7, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("assistant");
    // 3 个 text 段累积到 content
    expect(msgs[0].content).toBe("段1段2段3");
    // 相邻 text delta 合并到最后一个 text 块（流式合并是刻意设计）：
    // 段1+段2 合并 → thinking(思路1) text(段1段2) thinking(思路2) text(段3) = 2 thinking + 2 text
    const thinkBlocks = msgs[0].blocks!.filter((b) => b.type === "thinking");
    const textBlocks = msgs[0].blocks!.filter((b) => b.type === "text");
    expect(thinkBlocks).toHaveLength(2);
    expect(textBlocks).toHaveLength(2);
    expect(textBlocks[0].content).toBe("段1段2");
    expect(textBlocks[1].content).toBe("段3");
  });

  it("tool_call 在 turn 内但无 tool/result → status 保持 completed", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/tool_call", {
        toolCallId: "tc-orphan",
        name: "read",
        args: {},
      }),
      ev(3, "assistant/text", { content: "回答" }),
      ev(4, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const toolCallBlock = msgs[0].blocks!.find((b) => b.type === "tool_call");
    expect(toolCallBlock!.toolCall?.status).toBe("completed");
    // result 为 undefined（未配对）
    expect(toolCallBlock!.toolCall?.result).toBeUndefined();
  });

  it("assistant 事件无 turn/start 也能正常构造消息", () => {
    const events: LiriEvent[] = [
      ev(1, "assistant/text", { content: "孤儿回复" }),
    ];
    const msgs = deriveConversationBlocks(events);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("assistant");
    expect(msgs[0].content).toBe("孤儿回复");
  });

  it("M2/T3-G2：带 messageId 的事件按消息归组（工具轮内容独立消息）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "问题" }),
      ev(3, "assistant/text", { content: "首答", messageId: "asst-1" }),
      ev(4, "assistant/tool_call", {
        toolCallId: "tc-1",
        name: "read",
        args: {},
        messageId: "asst-2",
      }),
      ev(5, "tool/result", { callSeq: 4, toolCallId: "tc-1", result: "ok" }),
      ev(6, "assistant/text", { content: "工具轮正文", messageId: "asst-2" }),
      ev(7, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    // 2 条 assistant 消息：首轮（asst-1）+ 工具轮（asst-2），不再并入首轮
    const assistants = msgs.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0].id).toBe("asst-1");
    expect(assistants[1].id).toBe("asst-2");
    // 工具轮消息含 tool_call 块
    expect(assistants[1].blocks!.some((b) => b.type === "tool_call")).toBe(
      true,
    );
    // status 无 messageId 不切换（保持复用当前消息）
    expect(assistants[0].content).toBe("首答");
  });
});

describe("deriveConversationBlocks — 中断提示链路 turn/end 透传（2026-08-24）", () => {
  it("turn/end 带 canceled → 当前 assistant 消息挂 finishReason", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "有正文", messageId: "asst-1" }),
      ev(3, "turn/end", { turn: 1, finishReason: "canceled" }),
    ];
    const msgs = deriveConversationBlocks(events);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.finishReason).toBe("canceled");
  });

  it("turn/end 到达时 current 已 flush → lastAssistantMsg 兜底挂上", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "回答1", messageId: "asst-1" }),
      ev(3, "user/message", { content: "追问", messageId: "u-1" }),
      ev(4, "assistant/text", { content: "回答2", messageId: "asst-2" }),
      ev(5, "turn/end", { turn: 2, finishReason: "canceled" }),
    ];
    const msgs = deriveConversationBlocks(events);
    const asst2 = msgs.find((m) => m.id === "asst-2");
    expect(asst2?.finishReason).toBe("canceled");
  });

  it("turn/end 无 finishReason → 条件赋值不清掉已有值", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "有正文", messageId: "asst-1" }),
      ev(3, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.finishReason).toBeUndefined();
  });

  // 2026-11-03 P1：主循环终止原因（`turn/end.terminationReason`）透传到消息，
  // 供 ChatMessage 渲染"本轮为什么停下"的可见徽标。
  it("turn/end 带 terminationReason → assistant 消息挂上，且与 finishReason 互不覆盖", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "有正文", messageId: "asst-1" }),
      ev(3, "turn/end", {
        turn: 1,
        finishReason: "tool_use",
        terminationReason: "no_progress",
      }),
    ];
    const msgs = deriveConversationBlocks(events);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.finishReason).toBe("tool_use");
    expect(asst?.terminationReason).toBe("no_progress");
  });

  it("turn/end 无 terminationReason → 该字段保持未定义（正常收尾不造文案）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", { content: "有正文", messageId: "asst-1" }),
      ev(3, "turn/end", { turn: 1, finishReason: "stop" }),
    ];
    const msgs = deriveConversationBlocks(events);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.terminationReason).toBeUndefined();
  });
});

describe("deriveConversationBlocks — 待审批工具卡状态（2026-11-12）", () => {
  const toolCard = (msgs: ReturnType<typeof deriveConversationBlocks>) =>
    msgs.flatMap((m) => m.blocks ?? []).find((b) => b.type === "tool_call")
      ?.toolCall;

  it("awaiting_approval 结果 ⇒ status=running（副标题不写「已…」，与 ⏳ 徽标一致）", () => {
    const msgs = deriveConversationBlocks([
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/tool_call", {
        toolCallId: "tc-aw",
        name: "file_write",
        args: { file_path: "a.txt", content: "hi" },
      }),
      ev(3, "tool/result", {
        callSeq: 0,
        toolCallId: "tc-aw",
        result: JSON.stringify({
          status: "awaiting_approval",
          pendingApproval: true,
          inboxId: "ib-1",
        }),
      }),
    ]);
    const tc = toolCard(msgs);
    expect(tc?.pendingApproval).toBe(true);
    expect(tc?.status).toBe("running");
  });

  it("负向对照：终态失败结果 ⇒ status=failed 且清除 pendingApproval", () => {
    const msgs = deriveConversationBlocks([
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/tool_call", {
        toolCallId: "tc-done",
        name: "file_write",
        args: { file_path: "a.txt", content: "hi" },
      }),
      ev(3, "tool/result", {
        callSeq: 0,
        toolCallId: "tc-done",
        result: "⚠️ 工具执行失败: 用户拒绝执行该工具调用（file_write）",
        isError: true,
      }),
    ]);
    const tc = toolCard(msgs);
    expect(tc?.pendingApproval).toBeUndefined();
    expect(tc?.status).toBe("failed");
  });
});

describe("deriveConversationBlocks — 提问结算映射（L4，2026-12-12）", () => {
  const question = (qid: string) =>
    ev(2, "assistant/question" as LiriEvent["type"], {
      questionId: qid,
      question: "继续？",
      header: "确认",
      options: [{ label: "是" }],
    });

  it("suspension_settled(同 questionId) ⇒ 该提问块 settled=true（卡片锁定）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      question("q1"),
      ev(3, "assistant/status" as LiriEvent["type"], {
        content: "上一条提问已超时，已按 fail-closed 结算（未获回答）",
        statusType: "suspension_settled",
        questionId: "q1",
      }),
    ];
    const blocks = deriveConversationBlocks(events).flatMap(
      (m) => m.blocks ?? [],
    );
    const qb = blocks.find((b) => b.type === "question");
    expect(qb?.settled).toBe(true);
  });

  it("suspension_settled 的 questionId 不匹配 ⇒ 不误标别的提问（结构化配对）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      question("q1"),
      ev(3, "assistant/status" as LiriEvent["type"], {
        content: "结算",
        statusType: "suspension_settled",
        questionId: "q2",
      }),
    ];
    const blocks = deriveConversationBlocks(events).flatMap(
      (m) => m.blocks ?? [],
    );
    const qb = blocks.find((b) => b.type === "question");
    expect(qb?.settled).toBeUndefined();
  });

  it("无结算事件 ⇒ 提问块不带 settled（未结算不等于已结算）", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      question("q1"),
    ];
    const blocks = deriveConversationBlocks(events).flatMap(
      (m) => m.blocks ?? [],
    );
    const qb = blocks.find((b) => b.type === "question");
    expect(qb?.settled).toBeUndefined();
  });
});

describe("deriveConversationBlocks — 审批等待提示剥离（2026-11-12）", () => {
  it("增量派生：turn/end 标 awaiting_approval 后 flush 的消息已剥掉提示（不闪现）", () => {
    const deriver = new IncrementalDeriver({ sessionId: SID });
    // 第一帧：正文已到、turn/end 未到 ⇒ 当前消息仍 open
    const head: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", {
        content: `我要写文件。\n\n${AWAITING_APPROVAL_NOTICE}`,
        messageId: "asst-1",
      }),
    ];
    expect(deriver.derive(head)).toHaveLength(1);
    // 第二帧：turn/end 标 awaiting_approval ⇒ flush 时应同时剥掉提示
    const msgs = deriver.derive([
      ...head,
      ev(3, "turn/end", { turn: 1, terminationReason: "awaiting_approval" }),
    ]);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.content).toBe("我要写文件。");
    const textBlocks = (asst?.blocks ?? []).filter((b) => b.type === "text");
    expect(textBlocks.every((b) => !b.content.includes("等待你的审批"))).toBe(
      true,
    );
  });

  it("L5：session/suspension(suspended) 等价于审批收尾 ⇒ flush 并剥掉提示", () => {
    const deriver = new IncrementalDeriver({ sessionId: SID });
    const head: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "assistant/text", {
        content: `我要写文件。\n\n${AWAITING_APPROVAL_NOTICE}`,
        messageId: "asst-1",
      }),
    ];
    expect(deriver.derive(head)).toHaveLength(1);
    // 挂起轮不写 turn/end ⇒ 收尾语义由 suspension(suspended) 承担（同一判定口径）
    const msgs = deriver.derive([
      ...head,
      ev(3, "session/suspension", { phase: "suspended", turn: 1 }),
    ]);
    const asst = msgs.find((m) => m.id === "asst-1");
    expect(asst?.content).toBe("我要写文件。");
    expect(asst?.finishReason).toBe("awaiting_approval");
    expect(asst?.terminationReason).toBe("awaiting_approval");
  });
});
