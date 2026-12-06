/**
 * N-5（2026-11-06 真机）：端点态助手片段不得合并进同一气泡。
 *
 * 现场（`session_mw4vwtmp38957bec2f`）：同一轮先后产生「⏸ 等待审批」「⚠️ 本次未能生成
 * 回复」「❌ 编排任务执行失败」三段收尾文案，Phase 2 把它们合并成一个气泡 ⇒ 用户同时
 * 看到互相矛盾的结论（等待审批 / 未生成 / 已处理 / 异常结束）。
 *
 * 锁：带结构化端点标记（`metadata.finishReason` / `terminationReason` /
 * `emptyOutputFallback` / 顶层 `finishReason`）的片段各自成气泡；正常轮次仍合并。
 */
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

vi.mock("@/utils/planRestore", () => ({ restorePlanTasks: vi.fn() }));
vi.mock("../chat-history.slice", () => ({
  setSessionCache: vi.fn(),
  enqueueSaveBlocks: vi.fn(),
}));

import { setMessagesImpl } from "../chat-message-set-messages";

const SID = "sid-n5";

function msg(
  partial: Partial<Message> & Pick<Message, "id" | "role">,
): Message {
  return {
    session_id: SID,
    timestamp: 1000,
    content: "",
    ...partial,
  } as Message;
}

function harness() {
  let state: Record<string, unknown> = { sessionFiles: [] };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  const get = () => state;
  return {
    run: (messages: Message[]) =>
      setMessagesImpl(set as never, get as never, messages),
    messages: () => state.messages as Message[],
  };
}

describe("setMessagesImpl — 端点态气泡不合并（N-5）", () => {
  it("等待审批 / 空输出兜底 / 编排失败 ⇒ 三个独立气泡，互不串文案", () => {
    const h = harness();
    h.run([
      msg({ id: "u1", role: "user", content: "开发游戏", lastEventSeq: 1 }),
      msg({
        id: "a1",
        role: "assistant",
        content: "先确认环境能力。\n\n⏸ 有工具调用正在等待你的审批",
        lastEventSeq: 2,
        metadata: { finishReason: "awaiting_approval", terminationReason: "awaiting_approval" },
      }),
      msg({
        id: "a2",
        role: "assistant",
        content: "⚠️ 本次未能生成回复（模型本轮未产出可见内容）",
        lastEventSeq: 3,
        metadata: { emptyOutputFallback: true, terminationReason: "awaiting_approval" },
      }),
      msg({
        id: "a3",
        role: "assistant",
        content: "❌ 编排任务执行失败：Planner 输出无法解析为有效计划",
        lastEventSeq: 4,
        metadata: { terminationReason: "completed" },
        blocks: [
          { id: "b3", type: "text", content: "❌ 编排任务执行失败" },
          {
            id: "inbox_1",
            type: "inbox",
            content: "",
            inboxData: {
              inboxId: "inbox_1",
              type: "approval",
              title: "工具审批: bash",
              content: "mkdir",
              status: "replied",
              priority: "normal",
              actions: [{ label: "批准", reply: "approve" }],
            },
          },
        ],
      }),
    ]);

    const out = h.messages();
    expect(out.map((m) => m.id)).toEqual(["u1", "a1", "a2", "a3"]);
    // 每个气泡只带自己的结论，不再出现"同一气泡两种矛盾结论"
    expect(out[1].content).toContain("等待你的审批");
    expect(out[1].content).not.toContain("未能生成回复");
    expect(out[2].content).toContain("未能生成回复");
    expect(out[2].content).not.toContain("编排任务执行失败");
    expect(out[3].content).toContain("编排任务执行失败");
    expect(out[3].content).not.toContain("等待你的审批");
  });

  it("顶层 finishReason=error 同样视为端点态（metadata 缺失时的兜底）", () => {
    const h = harness();
    h.run([
      msg({
        id: "a1",
        role: "assistant",
        content: "报错结束",
        lastEventSeq: 2,
        finishReason: "error",
      }),
      msg({
        id: "a2",
        role: "assistant",
        content: "后续片段",
        lastEventSeq: 3,
      }),
    ]);
    expect(h.messages().map((m) => m.id)).toEqual(["a1", "a2"]);
  });

  it("正常轮次（stop / tool_calls / 无标记）仍合并为一条", () => {
    const h = harness();
    h.run([
      msg({ id: "a1", role: "assistant", content: "第一段", lastEventSeq: 2, finishReason: "tool_calls" }),
      msg({ id: "a2", role: "assistant", content: "第二段", lastEventSeq: 3, finishReason: "stop" }),
    ]);
    const out = h.messages();
    expect(out).toHaveLength(1);
    expect(out[0].content).toContain("第一段");
    expect(out[0].content).toContain("第二段");
  });

  // 2026-12-06（真机 `session_mxa7h10r0a91d1ba17`）：失败残片只有 status 块、
  // 无 finishReason/terminationReason ⇒ 旧判据漏判，被并入重试成功回复的同一气泡。
  it("content 为空、仅失败 status 块（无终态字段）⇒ 独立气泡，不并入重试回复", () => {
    const h = harness();
    h.run([
      msg({
        id: "a1",
        role: "assistant",
        content: "",
        lastEventSeq: 2,
        blocks: [
          { id: "b1", type: "status", content: "❌ 模型服务认证失败，请检查 API Key 是否正确" },
          { id: "b2", type: "status", content: "⚠️ 本次回复未生成内容，请重试或检查模型/网络状态。" },
        ],
      }),
      msg({
        id: "a2",
        role: "assistant",
        content: "我先重新取证，不凭记忆下结论。",
        lastEventSeq: 3,
        blocks: [
          { id: "b3", type: "text", content: "我先重新取证，不凭记忆下结论。" },
        ],
      }),
    ]);

    const out = h.messages();
    expect(out.map((m) => m.id)).toEqual(["a1", "a2"]);
    // 失败残片单独成气泡，且状态文案被提升为 content（不渲染空气泡）
    expect(out[0].content).toContain("模型服务认证失败");
    // 成功回复不得携带上一段失败状态
    expect(out[1].blocks?.some((b) => b.type === "status")).toBe(false);
    expect(out[1].content).toContain("我先重新取证");
  });

  it("content 为空、仅 thinking 块 ⇒ 同样视为端点残片，不并入后续回复", () => {
    const h = harness();
    h.run([
      msg({
        id: "a1",
        role: "assistant",
        content: "",
        lastEventSeq: 2,
        blocks: [{ id: "b1", type: "thinking", content: "思考中断" }],
      }),
      msg({ id: "a2", role: "assistant", content: "继续", lastEventSeq: 3 }),
    ]);
    expect(h.messages().map((m) => m.id)).toEqual(["a1", "a2"]);
    expect(h.messages()[0].content).toContain("思考中断");
  });

  it("content 为空、仅 tool_call 块 ⇒ 仍合并（过程中间片段）", () => {
    const h = harness();
    h.run([
      msg({
        id: "a1",
        role: "assistant",
        content: "",
        lastEventSeq: 2,
        blocks: [
          {
            id: "b1",
            type: "tool_call",
            content: "file_read",
            toolCallId: "call_1",
            toolCall: { id: "call_1", name: "file_read", arguments: "{}", status: "completed" },
          },
        ],
      }),
      msg({ id: "a2", role: "assistant", content: "读完了", lastEventSeq: 3 }),
    ]);
    const out = h.messages();
    expect(out).toHaveLength(1);
    expect(out[0].blocks?.some((b) => b.type === "tool_call")).toBe(true);
    expect(out[0].content).toContain("读完了");
  });

  // 2026-12-06（真机 `sess-query-1`）：目标续跑提示是系统注入的模型输入，
  // 以 user 气泡显示会让用户误以为是自己说的话。
  it("系统续跑提示（metadata.systemResume）不进入用户消息流", () => {
    const h = harness();
    h.run([
      msg({ id: "u1", role: "user", content: "真实提问", lastEventSeq: 1 }),
      msg({ id: "a1", role: "assistant", content: "回复", lastEventSeq: 2 }),
      msg({
        id: "u2",
        role: "user",
        content: "未完成的目标仍处于打开状态，请继续推进",
        lastEventSeq: 3,
        metadata: { systemResume: true, idleContinuation: true },
      }),
    ]);
    expect(h.messages().map((m) => m.id)).toEqual(["u1", "a1"]);
  });
});
