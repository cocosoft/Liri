import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type http from "http";
import * as coreAPIModule from "../../src/runtime/api/CoreAPIImpl";
import type { HandlerCtx } from "../../src/infrastructure/http/handlers/handler-utils";
import { handlePruneSession } from "../../src/infrastructure/http/handlers/session-handlers";

describe("会话修剪同步项目台账（Issue #1755 / #1791）", () => {
  const detached: Array<[string, string]> = [];
  const broadcasts: string[] = [];
  const deletedBroadcasts: string[] = [];
  const coreAPIStub = {
    listSessions: async () => [
      { id: "p1", metadata: { projectId: "proj-1", moduleType: "project" } },
      { id: "p2", metadata: { projectId: "proj-1", moduleType: "project" } },
      { id: "c1", metadata: { moduleType: "chat" } },
    ],
    pruneSessions: async () => ({
      deletedCount: 2,
      deletedIds: ["p1", "c1"],
      preservedCount: 1,
      preservedIds: ["p2"],
      reason: "age",
    }),
    getWorkspaceOpsPort: async () => ({
      getProjectStore: async () => ({
        get: () => ({ id: "proj-1" }),
        detachSession: (projectId: string, sessionId: string) => {
          detached.push([projectId, sessionId]);
          return { id: projectId };
        },
      }),
    }),
  };
  const spy = spyOn(coreAPIModule, "getCoreAPI").mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    detached.length = 0;
    broadcasts.length = 0;
    deletedBroadcasts.length = 0;
  });

  test("prune 已删除的 project 会话被 detach，其它不处理", async () => {
    let status = 0;
    let payload = "";
    const ctx = {
      readRequestBody: async () => "",
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        broadcasts.push(event);
        if (event === "session:deleted" && typeof data?.id === "string") {
          deletedBroadcasts.push(data.id);
        }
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
        payload = chunk ?? "";
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };

    await handlePruneSession(ctx, req, res);

    expect(status).toBe(200);
    expect(detached).toEqual([["proj-1", "p1"]]);
    expect(broadcasts).toContain("session:pruned");
    expect(deletedBroadcasts).toEqual(["p1", "c1"]);
    expect(JSON.parse(payload)).toMatchObject({ success: true });
  });
});
