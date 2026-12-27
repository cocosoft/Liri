import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLogStorage } from "@modules/session/storage/EventLogStorage";
import { forkSessionFrom } from "@modules/session/gateway/forkSession";
import { buildSideChatTodoCleanupEvents } from "@modules/session/gateway/sideChatPolicy";
import { seedKernelFork } from "@modules/session/kernel/SessionFork";
import { JsonlSessionPersistence } from "@modules/session/kernel/JsonlSessionPersistence";
import { resetSessionLineage } from "@modules/session/lineage/sessionLineage";
import type { LiriEvent } from "@modules/session/types/events";
import type { UnifiedSession } from "@modules/session/types/UnifiedSession";

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sidechat-todo-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  resetSessionLineage();
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function ev(
  seq: number,
  type: LiriEvent["type"],
  data: Record<string, unknown>,
  sessionId = "s1"
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

function todoEvent(seq: number, sessionId = "s1"): LiriEvent {
  return ev(
    seq,
    "assistant/todo",
    {
      action: "write",
      taskCard: {
        title: "父任务卡",
        status: "executing",
        planId: "plan-1",
        tasks: [
          {
            id: "t1",
            name: "任务一",
            status: "in_progress",
            dependsOn: [],
          },
        ],
      },
    },
    sessionId
  );
}

function eventsWithTodo(): LiriEvent[] {
  return [
    ev(1, "turn/start", { turn: 1 }),
    ev(2, "user/message", { content: "开始", messageId: "u1" }),
    todoEvent(3),
    ev(4, "turn/end", { turn: 1, finishReason: "stop" }),
  ];
}

describe("sidechat 继承 todo 清理（Issue #74）", () => {
  test("buildSideChatTodoCleanupEvents 生成同 title/planId 的空任务卡事件", () => {
    const cleanup = buildSideChatTodoCleanupEvents(eventsWithTodo());
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]).toMatchObject({
      type: "assistant/todo",
      data: {
        action: "write",
        taskCard: {
          title: "父任务卡",
          status: "done",
          tasks: [],
          planId: "plan-1",
        },
      },
    });
    // 无 todo 事件时不产生清理事件
    expect(
      buildSideChatTodoCleanupEvents([
        ev(1, "turn/start", { turn: 1 }),
        ev(2, "turn/end", { turn: 1, finishReason: "stop" }),
      ])
    ).toEqual([]);
  });

  test("legacy sidechat fork 追加清空任务卡事件，普通 fork 保留任务卡", async () => {
    const root = newRoot();
    const hash = "default";
    mkdirSync(join(root, hash, "s1"), { recursive: true });
    const sourceLog = new EventLogStorage("s1", hash, root);
    for (const event of eventsWithTodo()) {
      await sourceLog.append({ ...event, seq: 0 } as LiriEvent);
    }
    const deps = {
      getSession: async (id: string) =>
        id === "s1"
          ? ({ id: "s1", metadata: {} } as UnifiedSession)
          : ({ id, metadata: {} } as UnifiedSession),
      createSession: async (params: {
        id?: string;
        metadata?: Record<string, unknown>;
      }) => {
        const id = params.id ?? "child";
        mkdirSync(join(root, hash, id), { recursive: true });
        return {
          id,
          metadata: { ...(params.metadata ?? {}) },
        } as unknown as UnifiedSession;
      },
      deleteSession: async (id: string) => {
        rmSync(join(root, hash, id), { recursive: true, force: true });
      },
      storageBasePath: join(root, hash),
    };

    const side = await forkSessionFrom(
      "s1",
      { childId: "child-side", sideChat: true },
      deps
    );
    expect(side.success).toBe(true);
    const sideEvents = await new EventLogStorage(
      "child-side",
      hash,
      root
    ).read({ fromSeq: 1, toSeq: 100, limit: 1000 });
    const sideTodos = sideEvents.filter((e) => e.type === "assistant/todo");
    expect(sideTodos).toHaveLength(2);
    expect(
      (sideTodos[sideTodos.length - 1]!.data as Record<string, unknown>)[
        "taskCard"
      ]
    ).toMatchObject({ title: "父任务卡", planId: "plan-1", tasks: [] });

    const normal = await forkSessionFrom(
      "s1",
      { childId: "child-normal" },
      deps
    );
    expect(normal.success).toBe(true);
    const normalEvents = await new EventLogStorage(
      "child-normal",
      hash,
      root
    ).read({ fromSeq: 1, toSeq: 100, limit: 1000 });
    const normalTodos = normalEvents.filter((e) => e.type === "assistant/todo");
    expect(normalTodos).toHaveLength(1);
    expect(
      (normalTodos[0]!.data as { taskCard?: { tasks?: unknown[] } }).taskCard
        ?.tasks
    ).toHaveLength(1);
  });

  test("seedKernelFork 支持追加 assistant/todo postSeedEvents", async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const prefix = eventsWithTodo();
    const cleanup = buildSideChatTodoCleanupEvents(prefix);
    const seed = await seedKernelFork(port, "s-child", prefix, [], cleanup);
    expect(seed).toEqual({ ok: true, copied: 4 });
    const reader = await port.openReadOnly("s-child");
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    await reader.close();
    expect(events).toHaveLength(5);
    expect(events[4]).toMatchObject({
      type: "assistant/todo",
      sessionId: "s-child",
      data: { action: "write", taskCard: { tasks: [] } },
    });
  });
});
