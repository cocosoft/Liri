/**
 * attachStreamImpl 单测（2026-11-18，Spec `.trae/specs/stream-attach.md` §6）
 *
 * 锁死"接入"的三条边界：
 * 1. 只读：不动 `isSending`、不发送消息；只登记 controller/isStreaming；
 * 2. 状态类 chunk 写既有字段（streamingStatus / executionPhase）；
 * 3. 结束/失败都以**服务端落盘**为正文唯一来源（拉一次消息做增量刷新），
 *    失败时同时把错误如实暴露，不假装接上了。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "@/services/chatService";

const mocks = vi.hoisted(() => ({
  attachStream: vi.fn(),
  getMessages: vi.fn(),
  runtimeStatus: vi.fn(),
}));

vi.mock("@/services/chatService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/chatService")>();
  return {
    ...actual,
    chatService: { ...actual.chatService, attachStream: mocks.attachStream },
  };
});

vi.mock("@/services/sessionService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/sessionService")>();
  return {
    ...actual,
    sessionService: {
      ...actual.sessionService,
      getMessages: mocks.getMessages,
    },
  };
});

vi.mock("@/services/sessionRuntimeService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/sessionRuntimeService")>();
  return {
    ...actual,
    getSessionRuntimeStatus: mocks.runtimeStatus,
  };
});

import { attachStreamImpl } from "../chat-message-actions";
import {
  REPLAY_UPDATE_FLUSH_INTERVAL_MS,
  ReplayUpdateBatcher,
} from "../streaming/replayUpdateBatcher";
import {
  __resetClientSessionScopeForTests,
  bumpClientSessionEpoch,
} from "../sessionScope";

const SID = "s_attach";

function harness() {
  let state: Record<string, unknown> = {
    messages: [{ id: "a1", session_id: SID, role: "assistant", content: "" }],
    streamControllers: {},
    pausedStreams: {},
    isStreaming: false,
    isSending: false,
    activeStreamSessionId: null,
    streamingStatus: "",
    executionPhase: null,
    error: null,
    errorCode: null,
    mergeRefreshedMessages: vi.fn(),
  };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  const get = () => state;
  return { set, get };
}

async function* chunks(...items: StreamChunk[]) {
  for (const item of items) yield item;
}

beforeEach(() => {
  __resetClientSessionScopeForTests();
  mocks.attachStream.mockReset();
  mocks.getMessages.mockReset();
  mocks.runtimeStatus.mockReset();
  mocks.runtimeStatus.mockResolvedValue({
    streaming: false,
    attachable: false,
  });
  mocks.getMessages.mockResolvedValue([
    { id: "a1", session_id: SID, role: "assistant", content: "最终正文" },
  ]);
});

describe("attachStreamImpl", () => {
  it("状态 chunk 写既有字段；结束时清理运行态并按落盘刷新", async () => {
    mocks.attachStream.mockReturnValue(
      chunks(
        { type: "status", content: "工具执行中" } as StreamChunk,
        { type: "done", content: "" } as StreamChunk,
      ),
    );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(h.get().isStreaming).toBe(false);
    expect(h.get().streamingStatus).toBe("");
    expect(h.get().streamControllers).toEqual({});
    expect(h.get().activeStreamSessionId).toBeNull();
    // 正文唯一来源 = 服务端落盘
    expect(h.get().mergeRefreshedMessages).toHaveBeenCalledWith([
      { id: "a1", session_id: SID, role: "assistant", content: "最终正文" },
    ]);
  });

  it("失败 chunk（404/409）⇒ 如实置错，仍刷新落盘内容", async () => {
    mocks.attachStream.mockReturnValue(
      chunks({
        type: "error",
        content: "本轮已结束（或超出接入窗口），已刷新为落盘内容",
        errorCode: "ATTACH_NO_ACTIVE_RUN",
      } as StreamChunk),
    );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(h.get().errorCode).toBe("ATTACH_NO_ACTIVE_RUN");
    expect(h.get().isStreaming).toBe(false);
    expect(h.get().mergeRefreshedMessages).toHaveBeenCalledTimes(1);
  });

  it("后台会话 attach 的状态/错误不得污染当前 UI 会话", async () => {
    mocks.attachStream.mockReturnValue(
      chunks(
        { type: "status", content: "后台状态" } as StreamChunk,
        {
          type: "execution_phase",
          executionPhase: {
            phase: "implementing",
            progress: 50,
            description: "后台阶段",
          },
        } as StreamChunk,
        {
          type: "error",
          content: "后台错误",
          errorCode: "ATTACH_NO_ACTIVE_RUN",
        } as StreamChunk,
      ),
    );
    const h = harness();
    const currentPhase = {
      phase: "analyzing",
      progress: 10,
      description: "当前会话阶段",
    };
    h.set({
      messages: [
        { id: "b1", session_id: "s_other", role: "assistant", content: "B" },
      ],
      error: "当前会话错误",
      errorCode: "CURRENT_ERROR",
      streamingStatus: "当前状态",
      executionPhase: currentPhase,
    });

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(h.get().error).toBe("当前会话错误");
    expect(h.get().errorCode).toBe("CURRENT_ERROR");
    expect(h.get().streamingStatus).toBe("当前状态");
    expect(h.get().executionPhase).toEqual(currentPhase);
    expect(h.get().isStreaming).toBe(false);
    expect(h.get().activeStreamSessionId).toBeNull();
  });

  it("长任务首次 cursor_gap ⇒ 用服务端 nextSeq 从当前最新帧重试一次并成功接入", async () => {
    mocks.attachStream
      .mockReturnValueOnce(
        chunks({
          type: "error",
          content: "游标已超出保留窗口（事件已被淘汰）",
          errorCode: "ATTACH_CURSOR_GAP",
          _meta: { nextSeq: 10555, runId: "run-long" },
        } as StreamChunk),
      )
      .mockReturnValueOnce(
        chunks(
          { type: "status", content: "工具执行中" } as StreamChunk,
          { type: "done", content: "" } as StreamChunk,
        ),
      );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(mocks.attachStream).toHaveBeenCalledTimes(2);
    expect(mocks.attachStream.mock.calls[0][1]).not.toHaveProperty("fromSeq");
    expect(mocks.attachStream.mock.calls[1][1]).toMatchObject({
      fromSeq: 10555,
      runId: "run-long",
    });
    expect(h.get().error).toBeNull();
    expect(h.get().errorCode).toBeNull();
    expect(h.get().isStreaming).toBe(false);
    expect(h.get().mergeRefreshedMessages).toHaveBeenCalledTimes(1);
  });

  it("重试后仍失败 ⇒ 如实置错并刷新落盘", async () => {
    mocks.attachStream.mockReturnValue(
      chunks({
        type: "error",
        content: "本轮已结束（或超出接入窗口），已刷新为落盘内容",
        errorCode: "ATTACH_NO_ACTIVE_RUN",
      } as StreamChunk),
    );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(mocks.attachStream).toHaveBeenCalledTimes(1);
    expect(h.get().errorCode).toBe("ATTACH_NO_ACTIVE_RUN");
    expect(h.get().mergeRefreshedMessages).toHaveBeenCalledTimes(1);
  });

  it("本会话已有本地流 ⇒ 不重复接入（不调用 attachStream）", async () => {
    const h = harness();
    h.set({
      streamControllers: { [SID]: new AbortController() },
      isStreaming: true,
    });

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(mocks.attachStream).not.toHaveBeenCalled();
    expect(h.get().isStreaming).toBe(true);
  });

  it("刷新结果返回时同会话 epoch 已推进 ⇒ 丢弃旧刷新", async () => {
    let resolveMessages!: (v: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => {
      resolveMessages = resolve;
    });
    mocks.attachStream.mockReturnValue(
      chunks({ type: "done", content: "" } as StreamChunk),
    );
    mocks.getMessages.mockReturnValue(pending);
    const h = harness();

    const running = attachStreamImpl(h.set as never, h.get as never, SID);
    await vi.waitFor(() => expect(mocks.getMessages).toHaveBeenCalledTimes(1));
    bumpClientSessionEpoch(SID);
    resolveMessages([
      { id: "a1", session_id: SID, role: "assistant", content: "旧刷新" },
    ]);
    await running;

    expect(h.get().mergeRefreshedMessages).not.toHaveBeenCalled();
  });

  it("接入不触碰 isSending（只读，不伪装成发送）", async () => {
    const h = harness();
    const seenSending: boolean[] = [];
    mocks.attachStream.mockImplementation(async function* () {
      seenSending.push(Boolean(h.get().isSending));
      yield { type: "status", content: "x" } as StreamChunk;
    });

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(seenSending).toEqual([false]);
    expect(h.get().isSending).toBe(false);
  });

  it("#2782 传输中断后按 lastSeq/runId 自动续传，不报流式响应中断", async () => {
    mocks.runtimeStatus.mockResolvedValue({
      streaming: true,
      attachable: true,
      runId: "run-2782",
    });
    mocks.attachStream
      .mockReturnValueOnce(
        chunks(
          {
            type: "text",
            content: "第一段",
            messageId: "a1",
            attachSeq: 0,
          } as StreamChunk,
          {
            type: "error",
            content: "连接中断",
            errorCode: "ATTACH_TRANSPORT_INTERRUPTED",
          } as StreamChunk,
        ),
      )
      .mockReturnValueOnce(
        chunks(
          {
            type: "attach_meta",
            content: "",
            runId: "run-2782",
            attachSeq: 1,
          } as StreamChunk,
          {
            type: "text",
            content: "续传",
            messageId: "a1",
            attachSeq: 1,
          } as StreamChunk,
          { type: "done", content: "" } as StreamChunk,
        ),
      );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(mocks.attachStream).toHaveBeenCalledTimes(2);
    expect(mocks.attachStream.mock.calls[1][1]).toMatchObject({
      fromSeq: 1,
      runId: "run-2782",
    });
    const msg = (
      h.get().messages as Array<{ id: string; content?: string }>
    ).find((m) => m.id === "a1");
    expect(msg?.content).toContain("第一段");
    expect(msg?.content).toContain("续传");
    expect(String(h.get().error ?? "")).not.toContain("流式响应中断");
  });

  it("#2783 attach_end(aborted) ⇒ 终止错误码不是 STREAM_INTERRUPTED", async () => {
    mocks.attachStream.mockReturnValue(
      chunks({
        type: "attach_end",
        content: "",
        runId: "run-x",
        lastSeq: 3,
        attachStatus: "aborted",
        terminationReason: "client_disconnected",
      } as StreamChunk),
    );
    const h = harness();

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(h.get().errorCode).toBe("STREAM_RUN_ABORTED");
    expect(h.get().isStreaming).toBe(false);
  });

  it("#2770 回放 text/tool chunk 在流结束前增量更新当前会话", async () => {
    const h = harness();
    let textDuringStream: string | undefined;
    mocks.attachStream.mockImplementation(async function* () {
      yield {
        type: "text",
        content: "增量正文",
        messageId: "a1",
      } as StreamChunk;
      textDuringStream = (
        (h.get().messages as Array<{ id: string; content?: string }>).find(
          (m) => m.id === "a1",
        ) ?? {}
      ).content;
      yield {
        type: "tool_call",
        content: "",
        messageId: "a1",
        toolCall: {
          id: "tc1",
          name: "bash",
          arguments: { command: "ls" },
          status: "running",
        },
      } as StreamChunk;
      yield {
        type: "tool_completed",
        content: "",
        tool_call_id: "tc1",
        tool_name: "bash",
        result_data: { ok: true },
      } as StreamChunk;
      yield { type: "done", content: "" } as StreamChunk;
    });

    await attachStreamImpl(h.set as never, h.get as never, SID);

    expect(textDuringStream).toContain("增量正文");
    const msg = (
      h.get().messages as Array<{
        id: string;
        content?: string;
        blocks?: unknown[];
      }>
    ).find((m) => m.id === "a1");
    expect(msg?.content).toContain("增量正文");
    expect(msg?.blocks?.length).toBeGreaterThan(0);
  });

  it("#2785 200 个 text 回放 chunk 合并批量更新：set(messages) ≤ 2 且正文完整", async () => {
    mocks.attachStream.mockReturnValue(
      (async function* () {
        for (let i = 0; i < 200; i++) {
          yield {
            type: "text",
            content: `t${i}-`,
            messageId: "a1",
          } as StreamChunk;
        }
        yield { type: "done", content: "" } as StreamChunk;
      })(),
    );
    const h = harness();
    let messageUpdates = 0;
    const baseSet = h.set;
    const recordingSet = (patch: Record<string, unknown>) => {
      if ("messages" in patch) messageUpdates += 1;
      baseSet(patch);
    };

    await attachStreamImpl(recordingSet as never, h.get as never, SID);

    expect(messageUpdates).toBeLessThanOrEqual(2);
    const msg = (
      h.get().messages as Array<{ id: string; content?: string }>
    ).find((m) => m.id === "a1");
    expect(msg?.content).toContain("t0-");
    expect(msg?.content).toContain("t199-");
    expect(h.get().isStreaming).toBe(false);
  });

  it("#2785 回放后立即 error：先 flush 已到达正文再写错误状态，仅刷新一次落盘", async () => {
    mocks.attachStream.mockReturnValue(
      (async function* () {
        for (let i = 0; i < 50; i++) {
          yield {
            type: "text",
            content: `e${i}-`,
            messageId: "a1",
          } as StreamChunk;
        }
        yield {
          type: "error",
          content: "接不上",
          errorCode: "ATTACH_NO_ACTIVE_RUN",
        } as StreamChunk;
      })(),
    );
    const h = harness();
    let messageUpdates = 0;
    let contentWhenErrorSet: string | undefined;
    const baseSet = h.set;
    const recordingSet = (patch: Record<string, unknown>) => {
      if ("messages" in patch) messageUpdates += 1;
      if (patch.error === "接不上") {
        contentWhenErrorSet = (
          (h.get().messages as Array<{ id: string; content?: string }>).find(
            (m) => m.id === "a1",
          ) ?? {}
        ).content;
      }
      baseSet(patch);
    };

    await attachStreamImpl(recordingSet as never, h.get as never, SID);

    expect(messageUpdates).toBeLessThanOrEqual(2);
    expect(contentWhenErrorSet).toContain("e0-");
    expect(contentWhenErrorSet).toContain("e49-");
    expect(mocks.getMessages).toHaveBeenCalledTimes(1);
    expect(h.get().mergeRefreshedMessages).toHaveBeenCalledTimes(1);
  });

  it("#2785 回放提前结束/中止：清理定时器且已到达正文已 flush", async () => {
    const activeBatchTimers = new Set<unknown>();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ) => {
        const id = realSetTimeout(handler, timeout, ...args);
        if (timeout === REPLAY_UPDATE_FLUSH_INTERVAL_MS) {
          activeBatchTimers.add(id);
        }
        return id;
      }) as typeof setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(globalThis, "clearTimeout")
      .mockImplementation(((id: unknown) => {
        activeBatchTimers.delete(id);
        return realClearTimeout(id as never);
      }) as typeof clearTimeout);
    try {
      mocks.attachStream.mockReturnValue(
        (async function* () {
          yield {
            type: "text",
            content: "first-",
            messageId: "a1",
          } as StreamChunk;
          yield {
            type: "text",
            content: "second-",
            messageId: "a1",
          } as StreamChunk;
        })(),
      );
      const h = harness();

      await attachStreamImpl(h.set as never, h.get as never, SID);

      expect(activeBatchTimers.size).toBe(0);
      const msg = (
        h.get().messages as Array<{ id: string; content?: string }>
      ).find((m) => m.id === "a1");
      expect(msg?.content).toContain("first-");
      expect(msg?.content).toContain("second-");
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it("#2785 ReplayUpdateBatcher dispose 取消待执行定时器", () => {
    const scheduled: Array<{ cb: () => void; cancelled: boolean }> = [];
    const flushed: number[][] = [];
    const batcher = new ReplayUpdateBatcher<number>(
      (items) => flushed.push(items),
      {
        schedule: (cb) => {
          const task = { cb, cancelled: false };
          scheduled.push(task);
          return () => {
            task.cancelled = true;
          };
        },
      },
    );

    batcher.push(1);
    batcher.push(2);
    expect(scheduled).toHaveLength(1);
    batcher.dispose();
    expect(scheduled[0]?.cancelled).toBe(true);
    scheduled[0]?.cb();
    expect(flushed).toEqual([]);
  });
});
