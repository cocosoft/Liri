import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type http from "http";
import * as coreAPIModule from "../../src/runtime/api/CoreAPIImpl";
import type { HandlerCtx } from "../../src/infrastructure/http/handlers/handler-utils";
import { handleGetSession } from "../../src/infrastructure/http/handlers/session-handlers";

describe("GET /v1/sessions/:id hasUnread 投影（Issue #1718）", () => {
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => ({
      id: "s1",
      title: "未读会话",
      updatedAt: 200,
      metadata: { lastReadAt: 100 },
    }),
  };
  const spy = spyOn(coreAPIModule, "getCoreAPI").mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());

  test("单条 GET 返回与列表一致的 hasUnread 投影", async () => {
    let status = 0;
    let payload = "";
    const ctx = {
      readRequestBody: async () => "",
      broadcastEvent: () => {},
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: "GET",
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
    await handleGetSession(ctx, req, res, "s1");
    expect(status).toBe(200);
    expect(JSON.parse(payload)).toMatchObject({
      id: "s1",
      hasUnread: true,
    });
  });
});
