import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type http from "http";
import * as coreAPIModule from "../../src/runtime/api/CoreAPIImpl";
import type { HandlerCtx } from "../../src/infrastructure/http/handlers/handler-utils";
import { handleGenerateTitle } from "../../src/infrastructure/http/handlers/session-handlers";

describe("POST /v1/sessions/:id/title 响应顺序（标题刷新竞态）", () => {
  const order: string[] = [];
  let renameShouldFail = false;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {
      order.push("ensure");
    },
    generateSessionTitle: async () => {
      order.push("generate");
      return "新标题";
    },
    renameSession: async () => {
      order.push("rename");
      if (renameShouldFail) throw new Error("rename failed");
    },
  };
  const spy = spyOn(coreAPIModule, "getCoreAPI").mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    order.length = 0;
    renameShouldFail = false;
  });

  function harness() {
    let status = 0;
    let payload = "";
    const ctx = {
      readRequestBody: async () =>
        JSON.stringify({ userMessage: "u", assistantResponse: "a" }),
      broadcastEvent: (name: string) => {
        order.push(`broadcast:${name}`);
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: "POST",
      headers: {},
    } as unknown as http.IncomingMessage;
    const res = {
      headersSent: false,
      writeHead: (code: number) => {
        status = code;
        res.headersSent = true;
      },
      end: (chunk?: string) => {
        order.push("respond");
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

  test("先 rename（持久化/广播由 SessionTitling 单点）再写响应，不重复广播", async () => {
    const h = harness();
    await h.run();
    expect(h.getStatus()).toBe(200);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      success: true,
      title: "新标题",
    });
    expect(order).toEqual(["ensure", "generate", "rename", "respond"]);
    expect(order).not.toContain("broadcast:session:renamed");
  });

  test("rename 失败 ⇒ 500 且不返回成功响应", async () => {
    renameShouldFail = true;
    const h = harness();
    await h.run();
    expect(h.getStatus()).toBe(500);
    expect(h.getPayload()).not.toContain("success");
    expect(order).not.toContain("broadcast:session:renamed");
  });
});
