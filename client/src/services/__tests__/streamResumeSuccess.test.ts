/**
 * 自动续跑成功收尾回归（P0-3，2026-12-20）
 *
 * 修复前：
 *  ① 可恢复中断（STREAM_INTERRUPTED / TIMEOUT / CONNECTION_RESET）先 yield error chunk 再 throw，
 *     且异常被 parsePayload / reader-loop / 外层 catch 吞掉 —— 前端已写入 store.error 与 ❌ 块；
 *  ② resume 路径收到 `[DONE]` 直接 return，不产出 done chunk ⇒ `receivedDone=false`
 *     ⇒ `abnormallyEnded=true` ⇒ 成功续跑被写成 finishReason:"abort"。
 *
 * 锁定：主链可恢复中断 → 自动续跑成功 ⇒ 不产出中间 error chunk，文本落达且以 done 收尾。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createStreamReader: vi.fn(),
}));

vi.mock("../httpClient", () => ({
  createStreamReader: mocks.createStreamReader,
  http: {},
}));

import { chatService } from "../chatService";

function fakeReader(payloads: Uint8Array[]) {
  let index = 0;
  return {
    read: async () => {
      if (index >= payloads.length) {
        return { done: true, value: undefined };
      }
      const value = payloads[index++];
      return { done: false, value };
    },
    cancel: async () => {},
    releaseLock: () => {},
  };
}

function sseData(obj: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

describe("streamMessageWithReconnect：续跑成功收尾（P0-3）", () => {
  beforeEach(() => {
    mocks.createStreamReader.mockReset();
    vi.restoreAllMocks();
  });

  it("STREAM_INTERRUPTED → 检查点续跑成功：无中间 error chunk，正文落达并以 done 收尾", async () => {
    // 首条流：返回可恢复的中断错误帧（后端 provider 中断）
    mocks.createStreamReader.mockResolvedValueOnce(
      fakeReader([
        sseData({
          __pyapp_type: "error",
          __pyapp_error_code: "STREAM_INTERRUPTED",
          choices: [{ delta: { content: "连接中断" } }],
        }),
      ]),
    );

    const resumePayload =
      `data: ${JSON.stringify({
        __pyapp_type: "text",
        choices: [{ delta: { content: "恢复后的正文" } }],
      })}\n\n` + "data: [DONE]\n\n";

    vi.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = String(input);
      if (url.includes("/checkpoints/latest")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            checkpointAvailable: true,
            checkpointId: "cp-p03",
            stepIndex: 0,
          }),
        } as unknown as Response;
      }
      if (url.includes("/resume")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(resumePayload));
            controller.close();
          },
        });
        return {
          ok: true,
          status: 200,
          body,
        } as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const chunks: Array<{ type: string; content?: string }> = [];
    for await (const chunk of chatService.streamMessageWithReconnect(
      "你好",
      "sess-p03",
    )) {
      chunks.push(chunk as { type: string; content?: string });
    }

    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(
      chunks.some((c) => c.type === "text" && c.content === "恢复后的正文"),
    ).toBe(true);
    expect(chunks[chunks.length - 1]?.type).toBe("done");
  }, 15_000);
});
