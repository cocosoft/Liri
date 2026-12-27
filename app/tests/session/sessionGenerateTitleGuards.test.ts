import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type http from "http";
import * as coreAPIModule from "../../src/runtime/api/CoreAPIImpl";
import type { HandlerCtx } from "../../src/infrastructure/http/handlers/handler-utils";
import { handleGenerateTitle } from "../../src/infrastructure/http/handlers/session-handlers";

describe("POST /v1/sessions/:id/title 入参与会话校验（Issue #1313）", () => {
  let available = true;
  let generateCalls = 0;
  let renameCalls = 0;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    chatManager: {
      canUseSession: async () => available,
    },
    generateSessionTitle: async () => {
      generateCalls += 1;
      return "新标题";
    },
    renameSession: async () => {
      renameCalls += 1;
    },
  };
  const spy = spyOn(coreAPIModule, "getCoreAPI").mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    available = true;
    generateCalls = 0;
    renameCalls = 0;
  });

  function harness(body: unknown) {
    let status = 0;
    let payload = "";
    const ctx = {
      readRequestBody: async () => JSON.stringify(body),
      broadcastEvent: () => {},
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: "POST",
      headers: {},
      url: "/",
    } as unknown as http.IncomingMessage;
    const res = {
      headersSent: false,
      writeHead: (code: number) => {
        status = code;
        res.headersSent = true;
      },
      end: (chunk?: string) => {
        payload = chunk ?? "";
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    return {
      ctx,
      req,
      res,
      run: () => handleGenerateTitle(ctx, req, res, "s1"),
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test("会话不存在/不可访问 ⇒ 404 且不调用标题生成", async () => {
    available = false;
    const h = harness({ userMessage: "hi", assistantResponse: "hello" });
    await h.run();
    expect(h.getStatus()).toBe(404);
    expect(generateCalls).toBe(0);
    expect(renameCalls).toBe(0);
  });

  test("userMessage 缺失/空串/非字符串或 body 非对象 ⇒ 400 且不调用生成", async () => {
    for (const body of [
      {},
      { userMessage: "   ", assistantResponse: "a" },
      { userMessage: 123, assistantResponse: "a" },
      { userMessage: "u", assistantResponse: 1 },
      "not-object",
      null,
    ]) {
      const h = harness(body);
      await h.run();
      expect(h.getStatus()).toBe(400);
    }
    expect(generateCalls).toBe(0);
    expect(renameCalls).toBe(0);
  });
});
