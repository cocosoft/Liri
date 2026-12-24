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
import type { StreamChunk } from "@/services/chatService";
import { EventBasedStreamAggregator } from "../EventBasedStreamAggregator";
import { AWAITING_APPROVAL_NOTICE } from "@shared/types";

const SID = "sid-stream-test";

function chunk(
  type: StreamChunk["type"],
  content = "",
  extra: Partial<StreamChunk> = {},
): StreamChunk {
  return { type, content, ...extra } as StreamChunk;
}

describe("EventBasedStreamAggregator — M3-1", () => {
  let agg: EventBasedStreamAggregator;

  beforeEach(() => {
    agg = new EventBasedStreamAggregator();
  });

  it("空聚合器 → getEvents 为空", () => {
    expect(agg.getEvents()).toEqual([]);
    expect(agg.getTailSeq()).toBe(0);
  });

  it("text chunk → assistant/text 事件 + 自动 turn/start", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "你好"));
    const events = agg.getEvents();
    // 自动追加了 turn/start + assistant/text
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("turn/start");
    expect(events[1].type).toBe("assistant/text");
    expect((events[1].data as { content: string }).content).toBe("你好");
  });

  it("审批等待收尾提示的 text chunk 被丢弃（2026-11-12：不再流式闪现）", () => {
    agg.init([], SID);
    // 服务端以独立 text 块下发（可能带前导换行）⇒ 整块命中即丢弃，连 turn/start 都不补
    agg.appendChunk(chunk("text", `\n\n${AWAITING_APPROVAL_NOTICE}`));
    expect(agg.getEvents()).toEqual([]);
  });

  it("负向对照：含该提示的更长正文照常写入（只丢整块命中）", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", `${AWAITING_APPROVAL_NOTICE} 但这是更长的正文`));
    const texts = agg
      .getEvents()
      .filter((e) => e.type === "assistant/text");
    expect(texts).toHaveLength(1);
  });

  it("thinking chunk → assistant/thinking 事件", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("thinking", "思考中"));
    const events = agg.getEvents();
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("turn/start");
    expect(events[1].type).toBe("assistant/thinking");
  });

  it("tool_call chunk → assistant/tool_call 事件", () => {
    agg.init([], SID);
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: { id: "tc-1", name: "read", arguments: { path: "/x" } },
      }),
    );
    const events = agg.getEvents();
    const toolCallEvent = events.find((e) => e.type === "assistant/tool_call");
    expect(toolCallEvent).toBeDefined();
    const data = toolCallEvent!.data as {
      toolCallId: string;
      name: string;
    };
    expect(data.toolCallId).toBe("tc-1");
    expect(data.name).toBe("read");
  });

  it("M1/K2：同 toolCallId 的 tool_call chunk 去重——终态转 tool/result 不重复建卡", () => {
    agg.init([], SID);
    // tool_start（建卡，running）
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: {
          id: "tc-k2",
          name: "bash",
          arguments: { cmd: "ls" },
          status: "running",
        },
      }),
    );
    // tool_end（终态，completed + result）——同一 toolCallId
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: {
          id: "tc-k2",
          name: "bash",
          arguments: {},
          status: "completed",
          result: { success: true, data: "file.txt" },
        },
      }),
    );
    const events = agg.getEvents();
    // 只建 1 次卡 + 1 条 tool/result，无重复 assistant/tool_call（回放/实时对称）
    const toolCallEvents = events.filter(
      (e) => e.type === "assistant/tool_call",
    );
    expect(toolCallEvents).toHaveLength(1);
    const resultEvent = events.find((e) => e.type === "tool/result");
    expect(resultEvent).toBeDefined();
    const data = resultEvent!.data as {
      toolCallId: string;
      isError: boolean;
    };
    expect(data.toolCallId).toBe("tc-k2");
    expect(data.isError).toBe(false);
  });

  it("tool_completed chunk → tool/result 事件（callSeq 正确配对）", () => {
    agg.init([], SID);
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: { id: "tc-2", name: "bash", arguments: {} },
      }),
    );
    agg.appendChunk(
      chunk("tool_completed", "", {
        tool_call_id: "tc-2",
        result_data: { output: "done" },
      }),
    );
    const events = agg.getEvents();
    const resultEvent = events.find((e) => e.type === "tool/result");
    expect(resultEvent).toBeDefined();
    const data = resultEvent!.data as {
      callSeq: number;
      toolCallId: string;
    };
    expect(data.toolCallId).toBe("tc-2");
    expect(data.callSeq).toBeGreaterThan(0);
  });

  /**
   * RC-2（2026-12-07）：后端 todo 载荷是 `TodoBlockData.phase`，旧实现读 `status` ⇒
   * 任务卡 `status` 恒为 undefined（标题栏徽标全部消失）。本用例锁住 phase → status 映射。
   */
  it("todo chunk：phase 映射为 taskCard.status（RC-2）", () => {
    agg.init([], SID);
    agg.appendChunk(
      chunk("todo", "", {
        todoData: {
          title: "任务",
          phase: "executing",
          createdAt: 1,
          tasks: [
            { id: "1", name: "a", status: "completed", dependsOn: [] },
            {
              id: "2",
              name: "b",
              status: "in_progress",
              dependsOn: [],
              verified: false,
            },
          ],
        },
      }),
    );

    const todoEvent = agg.getEvents().find((e) => e.type === "assistant/todo");
    expect(todoEvent).toBeDefined();
    expect(
      (todoEvent!.data as { taskCard: { status: string } }).taskCard.status,
    ).toBe("executing");

    // 流式视图与回放同源：派生出的块也必须带 status
    const assistant = agg.deriveMessages().find((m) => m.role === "assistant");
    const block = assistant?.blocks?.find((b) => b.type === "todo");
    expect(block?.taskCard?.status).toBe("executing");
    // D3：逐项 verified 必须透传到块（UI 据此显示「待验证」）
    expect(block?.taskCard?.tasks?.[1]?.verified).toBe(false);
  });

  it("status(compaction) chunk → context/compaction 事件", () => {
    agg.init([], SID);
    agg.appendChunk(
      chunk("status", "压缩中", {
        statusType: "compaction",
        phase: "compacting",
      }),
    );
    const events = agg.getEvents();
    const compactionEvent = events.find((e) => e.type === "context/compaction");
    expect(compactionEvent).toBeDefined();
    expect((compactionEvent!.data as { phase: string }).phase).toBe(
      "compacting",
    );
  });

  it("error chunk → system/error 事件", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("error", "出错了", { errorCode: "TIMEOUT" }));
    const events = agg.getEvents();
    const errorEvent = events.find((e) => e.type === "system/error");
    expect(errorEvent).toBeDefined();
    const data = errorEvent!.data as { error: string; errorCode?: string };
    expect(data.error).toBe("出错了");
    expect(data.errorCode).toBe("TIMEOUT");
  });

  it("done chunk → turn/end 事件 + 关闭 turn", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "回复"));
    agg.appendChunk(chunk("done", "", { finishReason: "stop" }));
    const events = agg.getEvents();
    // turn/start + assistant/text + turn/end
    expect(events).toHaveLength(3);
    expect(events[2].type).toBe("turn/end");
    expect((events[2].data as { finishReason: string }).finishReason).toBe(
      "stop",
    );
  });

  // P1（2026-11-03）：终止判定随流末 usage 块先到、done 块后到 ⇒ 必须并入同一个 turn/end，
  // 使当轮流式视图与刷新后的事件回放同口径（用户不必重载才看到"为什么停下"）。
  it("usage 块的 terminationReason 并入 turn/end（done 块自身未携带时）", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "回复"));
    agg.appendChunk(chunk("usage", "", { terminationReason: "no_progress" }));
    agg.appendChunk(chunk("done", "", { finishReason: "tool_use" }));
    const events = agg.getEvents();
    const end = events.find((e) => e.type === "turn/end");
    expect(end).toBeDefined();
    expect(
      (end!.data as { terminationReason?: string }).terminationReason,
    ).toBe("no_progress");
    // 用户可见面：派生出的 assistant 消息必须带上该字段（ChatMessage 据此渲染徽标）
    const asst = agg.deriveMessages().find((m) => m.role === "assistant");
    expect(asst?.terminationReason).toBe("no_progress");
  });

  it("done 块自带 terminationReason 时优先于 usage 暂存值", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "回复"));
    agg.appendChunk(chunk("usage", "", { terminationReason: "timeout" }));
    agg.appendChunk(
      chunk("done", "", {
        finishReason: "stop",
        terminationReason: "max_turns",
      }),
    );
    const events = agg.getEvents();
    const end = events.find((e) => e.type === "turn/end");
    expect(
      (end!.data as { terminationReason?: string }).terminationReason,
    ).toBe("max_turns");
  });

  it("init 从已有 events 加载 → tailSeq 正确", () => {
    const existing = [
      {
        type: "turn/start" as const,
        seq: 1,
        time: 1000,
        sessionId: SID,
        data: { turn: 1 },
      },
      {
        type: "assistant/text" as const,
        seq: 2,
        time: 1001,
        sessionId: SID,
        data: { content: "历史" },
      },
    ];
    agg.init(existing, SID);
    expect(agg.getTailSeq()).toBe(2);
    agg.appendChunk(chunk("text", "新增"));
    const events = agg.getEvents();
    // 历史事件 + 新事件（turn 已开启，不重复 turn/start）
    expect(events).toHaveLength(3);
    expect(events[2].seq).toBe(3);
    expect(events[2].type).toBe("assistant/text");
  });

  it("流式过程中 deriveMessages 与回放一致", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "第一段"));
    agg.appendChunk(chunk("text", "第二段"));
    agg.appendChunk(chunk("done", "", { finishReason: "stop" }));

    const messages = agg.deriveMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    // content 累积所有 text
    expect(messages[0].content).toBe("第一段第二段");
  });

  it("非截断 usage、execution_phase、normal 水位不产生事件", () => {
    agg.init([], SID);
    // 1) usage 无 finishReason=length → 不产生事件
    agg.appendChunk(chunk("usage", "", { usage: undefined }));
    expect(agg.getEvents().length).toBe(0);
    // 2) execution_phase 缺 executionPhase 载荷 → 跳过
    agg.appendChunk(chunk("execution_phase", ""));
    expect(agg.getEvents().length).toBe(0);
    // 2b) 2026-11-24（批次 20）：带载荷也不再派生 assistant/progress 事件
    //     （该事件/进度块已下线，execution_phase 只驱动浮动栏状态）
    agg.appendChunk(
      chunk("execution_phase", "", {
        executionPhase: {
          phase: "implementing",
          progress: 40,
          description: "正在写入",
          steps: [{ name: "写入", status: "in_progress" }],
          currentStep: "写入",
        },
      }),
    );
    expect(agg.getEvents().length).toBe(0);
    // 3) context_state 水位 severity=normal → 不进事件流
    agg.appendChunk(
      chunk("context_state", "", {
        watermarkState: {
          severity: "normal",
          ratio: 0.5,
          currentTokens: 100,
          contextLimit: 200,
        },
      }),
    );
    expect(agg.getEvents().length).toBe(0);
  });

  it("reset 清空状态", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "内容"));
    agg.reset();
    expect(agg.getEvents()).toEqual([]);
    expect(agg.getTailSeq()).toBe(0);
    expect(agg.getLiveTurnSnapshot()).toBeNull();
  });

  it("init 可接收服务端 liveTurnSnapshot；同 turn 文本合并，turn/end 与新 turn 清空", async () => {
    const snapshot = {
      turnId: 1,
      status: 0,
      items: [
        {
          id: "a-old",
          role: "assistant",
          content: "old",
          completed: false,
        },
      ],
    };
    await agg.init(
      [
        {
          type: "turn/start",
          schemaVersion: 1,
          seq: 1,
          time: 1,
          sessionId: SID,
          data: { turn: 1 },
        } as never,
      ],
      SID,
      { liveTurnSnapshot: snapshot as never },
    );
    expect(agg.getLiveTurnSnapshot()).toEqual(snapshot);
    agg.appendChunk(chunk("text", " more", { messageId: "a1" }));
    const merged = agg.getLiveTurnSnapshot();
    expect(merged?.items.some(
      (i) => i.id === "a1" && i.content === " more",
    )).toBe(true);

    agg.appendChunk(chunk("done", "", { finishReason: "stop" }));
    expect(agg.getLiveTurnSnapshot()).toBeNull();
  });

  it("liveTurnSnapshot 与 server 对齐：同 id 追加、replace 覆盖、tool 角色/结果与上限", async () => {
    const snapshot = {
      turnId: 1,
      status: 0,
      items: [
        { id: "a1", role: "assistant", content: "old", completed: false },
      ],
    };
    await agg.init(
      [
        {
          type: "turn/start",
          schemaVersion: 1,
          seq: 1,
          time: 1,
          sessionId: SID,
          data: { turn: 1 },
        } as never,
      ],
      SID,
      { liveTurnSnapshot: snapshot as never },
    );
    agg.appendChunk(chunk("text", " added", { messageId: "a1" }));
    expect(
      agg.getLiveTurnSnapshot()?.items.find((i) => i.id === "a1")?.content,
    ).toBe("old added");
    agg.appendChunk(
      chunk("text", "reset", { messageId: "a1", replace: true } as never),
    );
    expect(
      agg.getLiveTurnSnapshot()?.items.find((i) => i.id === "a1")?.content,
    ).toBe("reset");
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: { id: "tc1", name: "bash", arguments: {} },
      }),
    );
    expect(
      agg.getLiveTurnSnapshot()?.items.find((i) => i.id === "tool:tc1")?.role,
    ).toBe("assistant");
    agg.appendChunk(
      chunk("tool_call", "", {
        toolCall: {
          id: "tc1",
          name: "bash",
          arguments: {},
          status: "completed",
          result: { ok: true },
        },
      }),
    );
    const toolItem = agg
      .getLiveTurnSnapshot()
      ?.items.find((i) => i.id === "tool:tc1");
    expect(toolItem?.result).toBe('{"ok":true}');
    expect(toolItem?.completed).toBe(true);
    const huge = "x".repeat(25_000);
    agg.appendChunk(chunk("text", huge, { messageId: "a-long" }));
    expect(
      agg.getLiveTurnSnapshot()?.items.find((i) => i.id === "a-long")
        ?.content.length,
    ).toBe(20_000);
  });

  it("稀疏基线缺失当前 turn 消息时用 liveTurnSnapshot 补全渲染消息", async () => {
    await agg.init([], SID, {
      liveTurnSnapshot: {
        turnId: 1,
        status: 0,
        items: [
          { id: "u-snap", role: "user", content: "question", completed: true },
          {
            id: "a-snap",
            role: "assistant",
            content: "full snapshot answer",
            completed: false,
          },
        ],
      } as never,
    });
    const messages = agg.deriveMessages();
    const answer = messages.find((m) => m.id === "a-snap");
    expect(answer?.content).toBe("full snapshot answer");
    expect(answer?.blocks?.[0]).toMatchObject({
      type: "text",
      content: "full snapshot answer",
    });
  });

  it("新 turn/start 清空服务端 liveTurnSnapshot", async () => {
    await agg.init([], SID, {
      liveTurnSnapshot: {
        turnId: 1,
        status: 0,
        items: [],
      } as never,
    });
    agg.appendChunk(chunk("text", "new turn"));
    expect(agg.getLiveTurnSnapshot()).toBeNull();
  });

  it("seq 单调递增", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "a"));
    agg.appendChunk(chunk("text", "b"));
    agg.appendChunk(chunk("text", "c"));
    const events = agg.getEvents();
    // turn/start + 3x assistant/text
    expect(events).toHaveLength(4);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].seq).toBeGreaterThan(events[i - 1].seq);
    }
  });

  /**
   * 2026-11-21 根因回归（真机块文本空白丢失）：
   * 原判据 `stripped.trim() === ""` 会把**纯空白正文帧**当空帧丢弃 —— provider 按 token/行分片时，
   * 空行与中英文间空格恰好落在独立分片 ⇒ 派生块被压平（`## 标题` → `##标题`、围栏闭合行被吞）。
   * 语义边界：只丢「含审批提示且剥离后为空」的帧；纯空白是正文结构，必须逐字保留。
   */
  it("纯空白 text chunk 必须保留（换行 / 空格是正文结构）", () => {
    agg.init([], SID);
    agg.appendChunk(chunk("text", "##"));
    agg.appendChunk(chunk("text", " "));
    agg.appendChunk(chunk("text", "标题"));
    agg.appendChunk(chunk("text", "\n\n"));
    agg.appendChunk(chunk("text", "- 中文 项"));
    agg.appendChunk(chunk("text", "\n\n```\nhello world\n```"));

    const texts = agg
      .getEvents()
      .filter((e) => e.type === "assistant/text")
      .map((e) => (e.data as { content: string }).content);
    expect(texts.join("")).toBe(
      "## 标题\n\n- 中文 项\n\n```\nhello world\n```",
    );
  });
});
