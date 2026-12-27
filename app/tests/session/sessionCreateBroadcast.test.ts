import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type http from "http";
import * as coreAPIModule from "../../src/runtime/api/CoreAPIImpl";
import type { HandlerCtx } from "../../src/infrastructure/http/handlers/handler-utils";
import { handleForkSession } from "../../src/infrastructure/http/handlers/session-handlers";
import { handleCreateSideChat } from "../../src/infrastructure/http/handlers/session-sidechat-handler";

describe("fork / sidechat 创建广播 session:created（Issue #971）", () => {
  const order: string[] = [];
  let forkSuccess = true;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => ({ id: "p1", metadata: {} }),
    listSessions: async () => [],
    forkSession: async () => {
      order.push("fork");
      return forkSuccess
        ? {
            success: true,
            session: { id: "child-1" },
            boundary: 1,
            copied: 1,
          }
        : { success: false, error: "fork failed" };
    },
  };
  const spy = spyOn(coreAPIModule, "getCoreAPI").mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    order.length = 0;
    forkSuccess = true;
  });

  function harness() {
    let status = 0;
    let payload = "";
    const ctx = {
      readRequestBody: async () => "{}",
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        order.push(`broadcast:${event}:${JSON.stringify(data)}`);
      },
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
        order.push("respond");
        payload = chunk ?? "";
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    return {
      ctx,
      req,
      res,
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test("fork 成功：广播 session:created 后再响应", async () => {
    const h = harness();
    await handleForkSession(h.ctx, h.req, h.res, "p1");
    expect(h.getStatus()).toBe(200);
    expect(order).toEqual([
      "fork",
      'broadcast:session:created:{"id":"child-1"}',
      "respond",
    ]);
  });

  test("sidechat 创建成功：广播 session:created 后再响应", async () => {
    const h = harness();
    await handleCreateSideChat(h.ctx, h.req, h.res, "p1");
    expect(h.getStatus()).toBe(201);
    expect(order).toEqual([
      "fork",
      'broadcast:session:created:{"id":"child-1"}',
      "respond",
    ]);
  });

  test("创建失败不广播 session:created", async () => {
    forkSuccess = false;
    const forkH = harness();
    await handleForkSession(forkH.ctx, forkH.req, forkH.res, "p1");
    expect(forkH.getStatus()).toBe(400);
    expect(order.some((o) => o.startsWith("broadcast:session:created"))).toBe(
      false
    );

    order.length = 0;
    const sideH = harness();
    await handleCreateSideChat(sideH.ctx, sideH.req, sideH.res, "p1");
    expect(sideH.getStatus()).toBe(409);
    expect(order.some((o) => o.startsWith("broadcast:session:created"))).toBe(
      false
    );
  });
});
