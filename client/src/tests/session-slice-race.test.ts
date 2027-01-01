/**
 * sessionSlice 竞态守卫回归测试（P0-1）
 *
 * sessionSlice 累计 10+ 处竞态守卫（_switchSeq、N1-N8、E1、G1/G2、R2 等），
 * 逻辑精密但此前零测试覆盖。本文件覆盖核心场景，防止重构静默破坏守卫：
 *  1. 404 降级（N1）：目标会话不存在 → 清理残留 + 切到最近会话
 *  2. R2 回退加载打断：getOrCreateSession 回退加载期间新切换 → 放弃 loadMessages
 *  3. 普通切换基线（防守卫误杀）
 *  4. 乱序切换（P1-2，放最后）：先发起的慢切换后完成 → 被丢弃
 *
 * Mock 策略：sessionSlice 对 sessionService 采用动态 import（`await import(...)`），
 * Vitest 对"动态 import + vi.mock 模块"的命中存在竞态（实测不稳定）。因此不 mock
 * sessionService 模块本身，改为 mock 其静态依赖 httpClient——无论动态 import 加载
 * 真实还是 mock 的 sessionService，行为都收敛到可控的 HTTP 响应，且真实模块的
 * N1 404 抛错路径（statusCode 404）被真实执行，覆盖更真实。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { create } from "zustand";
import type { SessionSlice } from "../stores/root-store/sessionSlice";
import { createSessionSlice } from "../stores/root-store/sessionSlice";

// ─── Mock 动态依赖 ───────────────────────────────────────
// httpClient：sessionService 的静态依赖（始终被拦截），控制所有 HTTP 行为
vi.mock("../services/httpClient", () => ({
  http: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    stream: vi.fn(),
  },
}));
vi.mock("../stores/chat", () => ({
  // N-56：switchChatSession 现在会调 store 的 setHasOlder（分页完整性标记），
  // 替身需同步补齐，否则切换流程在该调用处抛错中断（loadMessages 不再执行）。
  useChatStore: {
    getState: () => ({
      messages: [],
      setHasOlder: vi.fn(),
      setOldestSeq: vi.fn(),
      setHistoryPaging: vi.fn(),
    }),
    setState: vi.fn(),
  },
  _getCachedMessages: vi.fn(),
}));
vi.mock("../stores/chat/chatCoordinator", () => ({
  chatCoordinator: {
    stopMessage: vi.fn(),
    detachAndFlush: vi.fn().mockResolvedValue([]),
    abortPausedStream: vi.fn().mockResolvedValue(undefined),
    loadMessages: vi.fn().mockResolvedValue(undefined),
    clearMessages: vi.fn().mockResolvedValue(undefined),
    clearSessionQueue: vi.fn().mockResolvedValue(undefined),
    mergeRefreshedMessages: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("../utils/handleError", () => ({
  handleClientError: vi.fn(),
}));
vi.mock("../services/modelSwitchService", () => ({
  modelSwitchService: {
    getCurrent: vi.fn(),
    getTasks: vi.fn(),
    switch: vi.fn(),
  },
}));
vi.mock("../stores/modelSwitchStore", () => ({
  useModelSwitchStore: {
    getState: () => ({
      // 必须返回 Promise——switchChatSession 里 `loadCurrent().catch()` 调用
      loadCurrent: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

import i18n from "i18next";
import { http } from "../services/httpClient";
import { chatCoordinator } from "../stores/chat/chatCoordinator";
import { _getCachedMessages, useChatStore } from "../stores/chat";
import { handleClientError } from "../utils/handleError";
import { modelSwitchService } from "../services/modelSwitchService";
import { useToastStore } from "../stores/toastStore";
import { useSessionTabsStore } from "../stores/sessionTabsStore";

const mockHttp = vi.mocked(http);
const mockCoordinator = vi.mocked(chatCoordinator);
const mockGetCached = vi.mocked(_getCachedMessages);

// ─── 最小 SessionSlice store（单例；竞态守卫模块级变量共享）──────────
const useTestStore = create<SessionSlice>()((set, get, api) =>
  createSessionSlice(set as never, get as never, api as never),
);

function makeSession(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `会话${id}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messageCount: 0,
    roundCount: 0,
    workspaceId: undefined,
    modelId: undefined,
    ...extra,
  };
}

/** 手动可控 Promise */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("sessionSlice 竞态守卫（P0-1）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCached.mockReturnValue(null); // 缓存 miss，走网络 getMessages
    // 默认 HTTP 响应：成功空消息 / 默认会话（每个测试再按 URL 覆盖）
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    mockHttp.post.mockResolvedValue({ ok: true, data: makeSession("default") });
    useTestStore.setState({
      sessions: {},
      currentSessionId: null,
      chatSessions: [],
      switching: false,
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("404 降级：目标会话不存在 → 清理残留并切到最近会话（N1）", async () => {
    // 真实 sessionService.switch 对 404 抛出 statusCode=404 错误
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-ghost/switch"))
        return Promise.resolve({
          ok: false,
          error: { code: 404, message: "会话不存在" },
        });
      if (url.includes("/sess-next/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-next") });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    useTestStore.setState({
      chatSessions: [makeSession("sess-next"), makeSession("sess-ghost")],
      sessions: {
        "sess-ghost": {
          id: "sess-ghost",
          moduleType: "chat",
          workspaceId: "",
          title: "幽灵",
          createdAt: 1,
          updatedAt: 2,
          context: { moduleType: "chat" },
        },
      },
      currentSessionId: "sess-ghost",
    });
    useSessionTabsStore.setState({
      tabs: [
        { sessionId: "sess-ghost", title: "幽灵", kind: "main" },
        { sessionId: "sess-next", title: "最近会话", kind: "main" },
      ],
    });

    await useTestStore.getState().switchChatSession("sess-ghost");

    // 目标从列表移除，切到最近会话
    const state = useTestStore.getState();
    expect(state.chatSessions.some((s) => s.id === "sess-ghost")).toBe(false);
    expect(state.currentSessionId).toBe("sess-next");
    // 幽灵记录从 Hub 移除
    expect(state.sessions["sess-ghost"]).toBeUndefined();
    // 错误被清空（404 是业务路径，非错误态）
    expect(state.error).toBeNull();
    // Issue #1713：404 降级同步清理持久化标签中的 ghost 标签
    expect(useSessionTabsStore.getState().tabs.map((tab) => tab.sessionId)).toEqual([
      "sess-next",
    ]);
  });

  it("R2 回退加载：getOrCreateSession 回退加载期间发生新切换 → 放弃 loadMessages", async () => {
    const getMessagesDeferred = deferred<{
      ok: boolean;
      data: ReturnType<typeof makeSession>[];
    }>();
    // IIFE 的 getMessages(sess-chatA) 挂起（deferred），switchChatSession 的
    // getMessages(sess-chatB) 立即返回空
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sess-chatA/messages"))
        return getMessagesDeferred.promise;
      return Promise.resolve({ ok: true, data: [] });
    });
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-chatA/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-chatA") });
      if (url.includes("/sess-chatB/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-chatB") });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    const chatA = makeSession("sess-chatA");
    useTestStore.setState({
      chatSessions: [chatA, makeSession("sess-chatB")],
      sessions: {
        "sess-chatB": {
          id: "sess-chatB",
          moduleType: "chat",
          workspaceId: "",
          title: "B",
          createdAt: 1,
          updatedAt: 2,
          context: { moduleType: "chat" },
        },
      },
      // 当前会话是项目会话（非 chat）→ 触发回退分支
      currentSessionId: "sess-proj",
    });

    // 回退加载（IIFE 挂起在 getMessages）
    const fallbackId = useTestStore.getState().getOrCreateSession("chat");
    expect(fallbackId).toBe("sess-chatA");

    // 加载期间用户点侧栏切到 B（_switchSeq++）
    await useTestStore.getState().switchChatSession("sess-chatB");

    // 回退的 getMessages 此时才完成 → R2 守卫应放弃 loadMessages(chatA)
    getMessagesDeferred.resolve({ ok: true, data: [] });
    await Promise.resolve();
    await Promise.resolve();

    // loadMessages 只被 switchChatSession(B) 调用一次（chatA 回退被 R2 守卫放弃）
    expect(mockCoordinator.loadMessages).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().currentSessionId).toBe("sess-chatB");
  });

  it("普通切换：单次切换正常完成（基线，防守卫误杀）", async () => {
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-A/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-A") });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    mockHttp.get.mockResolvedValue({
      ok: true,
      data: [
        {
          id: "m1",
          role: "user",
          content: "hi",
          timestamp: 1,
          session_id: "sess-A",
        },
      ],
    });
    useTestStore.setState({
      chatSessions: [makeSession("sess-A")],
      currentSessionId: null,
    });

    await useTestStore.getState().switchChatSession("sess-A");

    expect(useTestStore.getState().currentSessionId).toBe("sess-A");
    expect(mockCoordinator.loadMessages).toHaveBeenCalledTimes(1);
    expect(mockCoordinator.loadMessages).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "m1" })],
      "sess-A",
    );
    // P1-20：切换会话清空仅属于上一会话的临时 UI 状态
    expect(useChatStore.setState).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingReplyToId: null,
        replyMessage: null,
        editTarget: null,
        recoverySessionId: null,
        rollbackSnapshot: null,
      }),
    );
  });

  it("乱序切换：先发起的慢切换后完成 → 被丢弃，currentSessionId 保持最新（P1-2）", async () => {
    const switchA = deferred<{
      ok: boolean;
      data: ReturnType<typeof makeSession>;
    }>();
    const switchB = deferred<{
      ok: boolean;
      data: ReturnType<typeof makeSession>;
    }>();
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-A/switch")) return switchA.promise;
      if (url.includes("/sess-B/switch")) return switchB.promise;
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
      currentSessionId: null,
    });

    // 先发起 A（挂起），再发起 B（挂起）——模拟快速连点
    const pA = useTestStore.getState().switchChatSession("sess-A");
    const pB = useTestStore.getState().switchChatSession("sess-B");

    // B 先完成（最新目标）
    switchB.resolve({ ok: true, data: makeSession("sess-B") });
    await pB;
    // A 后完成（过期，应被 _switchSeq 丢弃）
    switchA.resolve({ ok: true, data: makeSession("sess-A") });
    await pA;

    expect(useTestStore.getState().currentSessionId).toBe("sess-B");
    // 确保 handleClientError 未被当作普通错误调用（被丢弃是正常路径）
    expect(handleClientError).not.toHaveBeenCalled();
  });

  it("#2839 乱序切换：过期 A 在消息加载完成后不执行模型恢复等全局副作用", async () => {
    const loadA = deferred<{ ok: boolean; data: ReturnType<typeof makeSession>[] }>();
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sess-A/messages")) return loadA.promise;
      return Promise.resolve({ ok: true, data: [] });
    });
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-A/switch")) {
        return Promise.resolve({
          ok: true,
          data: makeSession("sess-A", { modelId: "model-A" }),
        });
      }
      if (url.includes("/sess-B/switch")) {
        return Promise.resolve({ ok: true, data: makeSession("sess-B") });
      }
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    vi.mocked(modelSwitchService.getCurrent).mockResolvedValue({
      modelUuid: "model-current",
    } as never);
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
      currentSessionId: null,
    });

    const pA = useTestStore.getState().switchChatSession("sess-A");
    await waitUntil(() =>
      mockHttp.get.mock.calls.some(([url]) =>
        String(url).includes("/sess-A/messages"),
      ),
    );

    await useTestStore.getState().switchChatSession("sess-B");
    expect(useTestStore.getState().currentSessionId).toBe("sess-B");

    // A 的慢消息加载迟到 ⇒ 不得为 A 恢复全局模型
    loadA.resolve({ ok: true, data: [] });
    await pA;

    expect(useTestStore.getState().currentSessionId).toBe("sess-B");
    expect(modelSwitchService.getCurrent).not.toHaveBeenCalled();
    expect(modelSwitchService.switch).not.toHaveBeenCalled();
  });
});

describe("P0 前端四项（F-01/F-04/F-05）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCached.mockReturnValue(null);
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    mockHttp.post.mockResolvedValue({ ok: true, data: makeSession("default") });
    useTestStore.setState({
      sessions: {},
      currentSessionId: null,
      chatSessions: [],
      switching: false,
      isLoading: false,
      error: null,
    });
  });

  it("F-01：list() 后端全失败时上抛，loadChatSessions 保留现有会话而非误清空", async () => {
    // 现有已加载的会话（模拟正常状态下已有列表）
    useTestStore.setState({
      chatSessions: [makeSession("sess-A")],
      currentSessionId: "sess-A",
    });
    // HTTP 失败（后端不可用），且无 Tauri 降级（getTauriCore 返回 null）→ list() 抛错
    mockHttp.get.mockRejectedValue(new Error("network down"));

    await useTestStore.getState().loadChatSessions();

    // 关键断言：list() 失败不再被当作"权威空列表"，现有会话与当前会话均保留
    const state = useTestStore.getState();
    expect(state.chatSessions.map((s) => s.id)).toContain("sess-A");
    expect(state.currentSessionId).toBe("sess-A");
  });

  it("F-04：补拉 loadConversation 期间发生切换 → 放弃补拉的 loadMessages（不跨会话覆盖）", async () => {
    // loadConversation(A) 挂起（deferred），模拟 补拉 慢返回
    const loadConvA = deferred<{
      ok: boolean;
      data: ReturnType<typeof makeSession>[];
    }>();
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: makeSession("sess-A") });
      // P2-4：列表请求带 `paginated=1` 查询串，兼容旧的无查询串形态
      if (url.includes("/v1/sessions?"))
        return Promise.resolve({
          ok: true,
          data: [makeSession("sess-A"), makeSession("sess-B")],
        });
      if (url.endsWith("/v1/sessions"))
        return Promise.resolve({
          ok: true,
          data: [makeSession("sess-A"), makeSession("sess-B")],
        });
      if (url.includes("/sess-A/messages")) return loadConvA.promise;
      // latch 非消息路径（如列表）默认空
      return Promise.resolve({ ok: true, data: [] });
    });
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-A/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-A") });
      if (url.includes("/sess-B/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-B") });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    // 预置 A、B 两个会话；当前无消息 → 触发补拉
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
      currentSessionId: "sess-A",
    });

    // loadChatSessions：进入补拉 path，loadConversation(A) 挂起
    const loadPromise = useTestStore.getState().loadChatSessions();
    await loadConvA; // 等第一次 await 命中（不 resolve，仅建立 pending）

    // 补拉挂起期间，用户切到 B（_switchSeq++）
    await useTestStore.getState().switchChatSession("sess-B");

    // 补拉此刻才返回
    loadConvA.resolve({ ok: true, data: [] });
    await loadPromise;

    // F-04 守卫：补拉 loadMessages 被放弃，只有 switchChatSession(B) 的 loadMessages 调用一次
    expect(mockCoordinator.loadMessages).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().currentSessionId).toBe("sess-B");
  });

  it("F-05：createChatSession 失败后 _pendingCreate 被清理，且不产生额外 unhandled rejection", async () => {
    // assert 复用后并发调用返回同一 Promise
    // create 失败（http.post reject）
    mockHttp.post.mockRejectedValue(new Error("create failed"));
    // moduleContext 为 chat，避免走 project workspace 分支
    useTestStore.setState({ currentSessionId: null, chatSessions: [] });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const p1 = useTestStore.getState().createChatSession("新会话");
    // 第二次调用应复用同一 Promise（G2）
    const p2 = useTestStore.getState().createChatSession("新会话");
    expect(p1).toBe(p2);

    await expect(p1).rejects.toBeTruthy();

    // 清理监听后微任务再 flush，确认后处理
    process.off("unhandledRejection", onUnhandled);
    await new Promise((r) => setImmediate(r));

    // F-05 核心：_pendingCreate 已重置（finally.catch 吞掉派生 rejection，无额外未处理拒绝）
    expect(unhandled.length).toBe(0);
    // 再次创建返回新 Promise（非复用的旧失败 Promise）
    const p3 = useTestStore.getState().createChatSession("新会话2");
    expect(p3).not.toBe(p1);
  });

  it("对话模块即使 moduleContext 残留 projectId，也不把新会话归到项目", async () => {
    mockHttp.post.mockResolvedValue({
      ok: true,
      data: makeSession("sess-chat"),
    } as never);
    vi.mocked(modelSwitchService.getCurrent).mockResolvedValue({
      modelUuid: "model-uuid",
    } as never);
    vi.mocked(modelSwitchService.getTasks).mockResolvedValue({} as never);
    useTestStore.setState({
      currentSessionId: null,
      chatSessions: [],
      // 模拟离开项目页后 moduleContext 仍残留 projectId 的窗口期
      moduleContext: {
        moduleType: "chat",
        projectId: "proj_stale",
        updatedAt: 0,
      },
    } as never);

    await useTestStore.getState().createChatSession("聊天会话");

    const calls = mockHttp.post.mock.calls;
    const call = calls[calls.length - 1];
    const body = (call?.[1] ?? {}) as Record<string, unknown>;
    expect(body.moduleType).toBe("chat");
    expect(body.projectId).toBeUndefined();
    expect(body.workspaceId).toBeUndefined();
  });

  it("Phase 0（#2826）：createChatSession 仅 detachAndFlush，不调用 stopAndFlush 中止旧会话", async () => {
    mockHttp.post.mockResolvedValue({
      ok: true,
      data: makeSession("sess-new-phase0"),
    } as never);
    vi.mocked(modelSwitchService.getCurrent).mockResolvedValue({
      modelUuid: "model-uuid",
    } as never);
    vi.mocked(modelSwitchService.getTasks).mockResolvedValue({} as never);
    useTestStore.setState({
      currentSessionId: "sess-prev",
      chatSessions: [makeSession("sess-prev")],
    } as never);

    await useTestStore.getState().createChatSession("新会话");

    expect(mockCoordinator.detachAndFlush).toHaveBeenCalledTimes(1);
    expect(mockCoordinator.stopMessage).not.toHaveBeenCalled();
  });

  it("togglePin 失败时上抛且不回写错误 pinned 状态", async () => {
    useTestStore.setState({
      chatSessions: [
        { ...makeSession("sess-A"), pinned: false },
        makeSession("sess-B"),
      ],
    });
    // setPinned 失败（http.patch 抛错）
    mockHttp.patch.mockRejectedValue(new Error("后端不可用"));

    await expect(useTestStore.getState().togglePin("sess-A")).rejects.toThrow(
      "后端不可用",
    );

    // 状态未被回写（pinned 仍为 false，未误标 true）
    const sA = useTestStore
      .getState()
      .chatSessions.find((s) => s.id === "sess-A");
    expect(sA?.pinned).toBe(false);
  });
});

describe("project 判定收敛（阶段一 4.2.1）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCached.mockReturnValue(null); // 缓存 miss
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    mockHttp.post.mockResolvedValue({ ok: true, data: makeSession("default") });
    useTestStore.setState({
      sessions: {},
      currentSessionId: null,
      chatSessions: [],
      switching: false,
      isLoading: false,
      error: null,
    });
  });

  it("legacy project 会话（无 metadata.moduleType/projectId，workspaceId=project-*）→ moduleType=project + projectId 兜底", async () => {
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({
        ok: true,
        data: [
          {
            ...makeSession("sess-legacy"),
            workspaceId: "project-oldid",
            metadata: { title: "对话 1", workspaceId: "project-oldid" },
          },
        ],
      });
    });

    await useTestStore.getState().loadChatSessions();

    const hub = useTestStore.getState().sessions["sess-legacy"];
    expect(hub?.moduleType).toBe("project");
    expect(hub?.projectId).toBe("project-oldid");
    expect(hub?.workspaceId).toBe("project-oldid");
  });

  it("chat 会话（无 workspaceId）→ moduleType=chat、projectId 缺省", async () => {
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({ ok: true, data: [makeSession("sess-chat")] });
    });

    await useTestStore.getState().loadChatSessions();

    const hub = useTestStore.getState().sessions["sess-chat"];
    expect(hub?.moduleType).toBe("chat");
    expect(hub?.projectId).toBeUndefined();
    expect(hub?.workspaceId).toBe("");
  });

  it("新 project 会话（metadata 齐全）→ 以 metadata 为事实面", async () => {
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({
        ok: true,
        data: [
          {
            ...makeSession("sess-proj"),
            workspaceId: "proj_1786517089415_ksbi6c",
            metadata: {
              workspaceId: "proj_1786517089415_ksbi6c",
              moduleType: "project",
              projectId: "proj_1786517089415_ksbi6c",
            },
          },
        ],
      });
    });

    await useTestStore.getState().loadChatSessions();

    const hub = useTestStore.getState().sessions["sess-proj"];
    expect(hub?.moduleType).toBe("project");
    expect(hub?.projectId).toBe("proj_1786517089415_ksbi6c");
    expect(hub?.workspaceId).toBe("proj_1786517089415_ksbi6c");
  });

  it("BUG-05：current 指向已不存在会话 → 回退最近会话并回写后端（自愈，不再每次告警）", async () => {
    // 后端 current 是幽灵 id（已删除），列表里只剩两条
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: makeSession("sess-gone") });
      return Promise.resolve({
        ok: true,
        data: [makeSession("sess-recent"), makeSession("sess-old")],
      });
    });
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-recent/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-recent") });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });

    await useTestStore.getState().loadChatSessions();

    // 回退目标由「列表顺序」决定（不同环境下 updatedAt 精度可能让两条并列），
    // 因此不断言具体是哪一条，只锁「一定不是幽灵 id」+「回写的是该 id」。
    const fallbackId = useTestStore.getState().currentSessionId;
    expect(fallbackId).not.toBe("sess-gone");
    expect(["sess-recent", "sess-old"]).toContain(fallbackId as string);
    // 关键：回退结果回写后端（否则下次加载仍读到幽灵 id，告警重复）
    await vi.waitFor(() => {
      expect(mockHttp.post).toHaveBeenCalledWith(
        expect.stringContaining(`/${fallbackId}/switch`),
      );
    });
  });

  it("BUG-05 负向：current 在列表内 ⇒ 不回写（不产生多余切换请求）", async () => {
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: makeSession("sess-a") });
      return Promise.resolve({
        ok: true,
        data: [makeSession("sess-a"), makeSession("sess-b")],
      });
    });

    await useTestStore.getState().loadChatSessions();
    // 留一个宏任务窗口：若误加回写，此处会捕获到 POST
    await new Promise((r) => setTimeout(r, 10));

    expect(useTestStore.getState().currentSessionId).toBe("sess-a");
    expect(mockHttp.post).not.toHaveBeenCalled();
  });
});

/** Hub 记录（SessionRecord）最小构造 —— 用于断言"清 chat 记录、保留其它模块" */
function makeHubRecord(id: string, moduleType: "chat" | "project") {
  return {
    id,
    moduleType,
    workspaceId: "",
    title: `会话${id}`,
    createdAt: 1,
    updatedAt: 2,
    context: { moduleType: "chat" as const },
  };
}

/** 轮询等待（真实定时器）：后台批删任务跨多个微/宏任务，等状态收敛后再断言 */
async function waitUntil(
  predicate: () => boolean,
  ticks = 50,
): Promise<boolean> {
  for (let i = 0; i < ticks; i++) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 0));
  }
  return predicate();
}

describe("方案 1（渐进 UI）：clearAllChatSessions 立即清空 + 后台批删", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCached.mockReturnValue(null);
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    mockHttp.post.mockResolvedValue({ ok: true, data: makeSession("default") });
    useToastStore.setState({ toasts: [] });
    useTestStore.setState({
      sessions: {},
      currentSessionId: null,
      chatSessions: [],
      switching: false,
      isLoading: false,
      clearingCount: 0,
      error: null,
    });
  });

  it("① 立即清空：批删未返回时列表已为 []、clearingCount = 目标数（Hub 保留非 chat）", async () => {
    // 批删请求挂起（deferred）——模拟后端的分钟级逐条删除
    const batch = deferred<{
      ok: boolean;
      data: { success: boolean; deleted: number; failed: number };
    }>();
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/v1/sessions/batch-delete")) return batch.promise;
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
      currentSessionId: "sess-A",
      sessions: {
        "sess-A": makeHubRecord("sess-A", "chat"),
        "sess-B": makeHubRecord("sess-B", "chat"),
        "sess-proj": makeHubRecord("sess-proj", "project"),
      },
    });

    await useTestStore.getState().clearAllChatSessions();

    // 关键：批删尚未返回，界面数据已清空 + 进行中计数已置
    const state = useTestStore.getState();
    expect(state.chatSessions).toEqual([]);
    expect(state.currentSessionId).toBeNull();
    expect(state.clearingCount).toBe(2);
    // SessionHub：chat 记录清掉，project 记录保留
    expect(state.sessions["sess-A"]).toBeUndefined();
    expect(state.sessions["sess-B"]).toBeUndefined();
    expect(state.sessions["sess-proj"]).toBeDefined();

    // 批删返回后 → 进行中计数复位
    batch.resolve({
      ok: true,
      data: { success: true, deleted: 2, failed: 0 },
    });
    await waitUntil(() => useTestStore.getState().clearingCount === 0);
    expect(useTestStore.getState().clearingCount).toBe(0);
  });

  it("② 完成后复位：clearingCount = 0 且 batchDelete 以完整 id 列表调用一次", async () => {
    mockHttp.post.mockImplementation((url: string) =>
      url.includes("/v1/sessions/batch-delete")
        ? Promise.resolve({
            ok: true,
            data: { success: true, deleted: 2, failed: 0 },
          })
        : Promise.resolve({ ok: true, data: makeSession("default") }),
    );
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
    });

    await useTestStore.getState().clearAllChatSessions();
    await waitUntil(() => useTestStore.getState().clearingCount === 0);

    // 1 个请求、完整 id 列表（不逐条）
    expect(mockHttp.post).toHaveBeenCalledTimes(1);
    expect(mockHttp.post).toHaveBeenCalledWith("/v1/sessions/batch-delete", {
      ids: ["sess-A", "sess-B"],
    });
    const state = useTestStore.getState();
    expect(state.clearingCount).toBe(0);
    expect(state.chatSessions).toEqual([]);
  });

  it("③ 空列表：不发批删请求、不置进行中计数", async () => {
    useTestStore.setState({ chatSessions: [] });

    await useTestStore.getState().clearAllChatSessions();

    expect(mockHttp.post).not.toHaveBeenCalled();
    expect(mockCoordinator.abortPausedStream).not.toHaveBeenCalled();
    expect(useTestStore.getState().clearingCount).toBe(0);
  });

  it("④ 批删整体抛错：回滚重拉列表 + error 可读文案 + clearingCount 复位", async () => {
    // 后端非 ok ⇒ sessionService.batchDelete 抛错（真实模块行为）
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/v1/sessions/batch-delete"))
        return Promise.resolve({
          ok: false,
          error: { code: 500, message: "批删失败" },
        });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    // 回滚时 loadChatSessions 从后端重拉 → 列表重新出现
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("/sessions/current"))
        return Promise.resolve({ ok: true, data: null });
      return Promise.resolve({
        ok: true,
        data: [makeSession("sess-A"), makeSession("sess-B")],
      });
    });
    useTestStore.setState({
      chatSessions: [makeSession("sess-A"), makeSession("sess-B")],
      currentSessionId: "sess-A",
    });

    await useTestStore.getState().clearAllChatSessions();
    // 先本地清空（乐观）
    expect(useTestStore.getState().chatSessions).toEqual([]);

    await waitUntil(() => useTestStore.getState().clearingCount === 0);

    const state = useTestStore.getState();
    expect(state.clearingCount).toBe(0);
    // 诚实回滚：后端确实没删成 ⇒ 列表重新出现（不留"假清空"）
    expect(state.chatSessions.map((s) => s.id).sort()).toEqual([
      "sess-A",
      "sess-B",
    ]);
    expect(state.error).toBeTruthy();
    expect(handleClientError).toHaveBeenCalled();
  });

  it("⑥ 混合列表：项目会话不进入批删目标且保留在本地列表（P0-F）", async () => {
    mockHttp.post.mockImplementation((url: string) =>
      url.includes("/v1/sessions/batch-delete")
        ? Promise.resolve({
            ok: true,
            data: { success: true, deleted: 1, failed: 0 },
          })
        : Promise.resolve({ ok: true, data: makeSession("default") }),
    );
    useTestStore.setState({
      chatSessions: [
        makeSession("sess-A"),
        makeSession("sess-proj", { workspaceId: "project-123" }),
      ],
      sessions: {
        "sess-A": makeHubRecord("sess-A", "chat"),
        "sess-proj": makeHubRecord("sess-proj", "project"),
      },
      currentSessionId: "sess-A",
    });

    await useTestStore.getState().clearAllChatSessions();
    await waitUntil(() => useTestStore.getState().clearingCount === 0, 500);

    expect(mockHttp.post).toHaveBeenCalledTimes(1);
    expect(mockHttp.post).toHaveBeenCalledWith("/v1/sessions/batch-delete", {
      ids: ["sess-A"],
    });
    expect(
      useTestStore.getState().chatSessions.map((s) => s.id),
    ).toEqual(["sess-proj"]);
  });

  it("⑦ 分页场景：先加载剩余页，未加载的 chat 会话也纳入批删目标（P0-F）", async () => {
    mockHttp.get.mockImplementation((url: string) => {
      if (url.includes("offset=1")) {
        return Promise.resolve({
          ok: true,
          data: { items: [makeSession("sess-C")], total: 2 },
        });
      }
      return Promise.resolve({ ok: true, data: { items: [], total: 0 } });
    });
    mockHttp.post.mockImplementation((url: string) =>
      url.includes("/v1/sessions/batch-delete")
        ? Promise.resolve({
            ok: true,
            data: { success: true, deleted: 2, failed: 0 },
          })
        : Promise.resolve({ ok: true, data: makeSession("default") }),
    );
    useTestStore.setState({
      chatSessions: [makeSession("sess-A")],
      chatSessionsLoadedCount: 1,
      chatSessionsTotal: 2,
      sessionsHasMore: true,
      currentSessionId: "sess-A",
    });

    await useTestStore.getState().clearAllChatSessions();
    await waitUntil(() => useTestStore.getState().clearingCount === 0, 500);

    const batchCall = mockHttp.post.mock.calls.find(([url]) =>
      String(url).includes("/v1/sessions/batch-delete"),
    );
    expect(batchCall).toBeDefined();
    const batchIds = (batchCall![1] as { ids: string[] }).ids;
    expect([...batchIds].sort()).toEqual(["sess-A", "sess-C"]);
  });

  it("⑤ 部分失败（deleted:2 / failed:1）：既有 toast 告警通道反映失败数 + clearingCount 复位", async () => {
    mockHttp.post.mockImplementation((url: string) =>
      url.includes("/v1/sessions/batch-delete")
        ? Promise.resolve({
            ok: true,
            data: { success: true, deleted: 2, failed: 1 },
          })
        : Promise.resolve({ ok: true, data: makeSession("default") }),
    );
    const tSpy = vi.spyOn(i18n, "t");
    useTestStore.setState({
      chatSessions: [
        makeSession("sess-A"),
        makeSession("sess-B"),
        makeSession("sess-C"),
      ],
    });

    try {
      await useTestStore.getState().clearAllChatSessions();
      await waitUntil(
        () =>
          useTestStore.getState().clearingCount === 0 &&
          useToastStore.getState().toasts.length > 0,
      );

      const warned = useToastStore
        .getState()
        .toasts.find((x) => x.type === "warning");
      expect(warned).toBeDefined();
      // 告警文案带实际失败数（toast 通道对用户可见）
      expect(tSpy).toHaveBeenCalledWith("chat.clearPartialFailed", {
        count: 1,
      });
      expect(useTestStore.getState().clearingCount).toBe(0);
    } finally {
      tSpy.mockRestore();
    }
  });
});

/**
 * 真机缺陷（2026-10-16）「编辑并另存为分支」：fork 后立刻 `switchChatSession`，但侧栏
 * `chatSessions` 尚未收录该新会话 ⇒ G5 守卫判「目标会话已不在列表」并**丢弃切换**（回落旧会话）
 * ⇒ 随后的 `editTruncate` 用旧会话消息 id 打新会话（Console：`Target message not found`）
 * ⇒ 截断落空、分支重载后旧消息回显。修法：切之前先 `upsertChatSession` 收录（本用例即其契约）。
 */
describe("SESS-25/26/27 前端竞态收口（2026-12-20）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCached.mockReturnValue(null);
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    mockHttp.post.mockResolvedValue({ ok: true, data: makeSession("default") });
    useToastStore.setState({ toasts: [] });
    useTestStore.setState({
      sessions: {},
      currentSessionId: null,
      currentTempSession: null,
      chatSessions: [],
      switching: false,
      isLoading: false,
      clearingCount: 0,
      error: null,
    } as never);
  });

  it("Issue #1714 切换到未加载分页中的会话仍成功并 upsert 到 chatSessions", async () => {
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-old/switch"))
        return Promise.resolve({
          ok: true,
          data: makeSession("sess-old", { title: "旧会话" }),
        });
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    mockHttp.get.mockResolvedValue({ ok: true, data: [] });
    useTestStore.setState({
      chatSessions: [makeSession("sess-new")],
      currentSessionId: "sess-new",
      sessionsHasMore: true,
    } as never);

    await useTestStore.getState().switchChatSession("sess-old");

    expect(useTestStore.getState().currentSessionId).toBe("sess-old");
    expect(
      useTestStore
        .getState()
        .chatSessions.some((s) => s.id === "sess-old")
    ).toBe(true);
  });

  it("SESS-25：删除非当前会话不中止当前会话的在途流", async () => {
    mockHttp.delete.mockResolvedValue({ ok: true, data: { success: true } });
    useTestStore.setState({
      chatSessions: [makeSession("sess-cur"), makeSession("sess-other")],
      currentSessionId: "sess-cur",
    });

    await useTestStore.getState().deleteChatSession("sess-other");

    expect(mockCoordinator.stopMessage).not.toHaveBeenCalled();
    expect(useTestStore.getState().currentSessionId).toBe("sess-cur");
    expect(useTestStore.getState().chatSessions.map((s) => s.id)).toEqual([
      "sess-cur",
    ]);
  });

  it("SESS-26：createChatSession 创建在途期间切换会话 ⇒ 过期创建不清空消息/不覆盖当前会话", async () => {
    const createDeferred = deferred<{
      ok: boolean;
      data: ReturnType<typeof makeSession>;
    }>();
    mockHttp.post.mockImplementation((url: string) => {
      if (url.includes("/sess-B/switch"))
        return Promise.resolve({ ok: true, data: makeSession("sess-B") });
      if (url === "/v1/sessions" || url.endsWith("/v1/sessions"))
        return createDeferred.promise;
      return Promise.resolve({ ok: true, data: makeSession("default") });
    });
    vi.mocked(modelSwitchService.getCurrent).mockResolvedValue({
      modelUuid: "model-uuid",
    } as never);
    vi.mocked(modelSwitchService.getTasks).mockResolvedValue({} as never);
    useTestStore.setState({
      moduleContext: { moduleType: "chat", updatedAt: 0 },
      chatSessions: [makeSession("sess-B")],
      currentSessionId: null,
    } as never);

    const creating = useTestStore.getState().createChatSession("新会话");
    // 等创建请求真正挂起
    await waitUntil(() => mockHttp.post.mock.calls.length > 0);

    await useTestStore.getState().switchChatSession("sess-B");
    expect(useTestStore.getState().currentSessionId).toBe("sess-B");

    mockCoordinator.clearMessages.mockClear();
    mockCoordinator.loadMessages.mockClear();
    createDeferred.resolve({ ok: true, data: makeSession("sess-new") });
    await creating;

    // 过期创建：不清空消息区、不覆盖当前会话
    expect(mockCoordinator.clearMessages).not.toHaveBeenCalled();
    expect(useTestStore.getState().currentSessionId).toBe("sess-B");
  });

  it("SESS-27：清空历史同时清除 currentTempSession", async () => {
    mockHttp.post.mockImplementation((url: string) =>
      url.includes("/v1/sessions/batch-delete")
        ? Promise.resolve({
            ok: true,
            data: { success: true, deleted: 1, failed: 0 },
          })
        : Promise.resolve({ ok: true, data: makeSession("default") }),
    );
    useTestStore.setState({
      chatSessions: [makeSession("sess-A")],
      currentSessionId: "sess-A",
      currentTempSession: makeSession("sess-temp"),
    } as never);

    await useTestStore.getState().clearAllChatSessions();
    await waitUntil(() => useTestStore.getState().clearingCount === 0);

    expect(useTestStore.getState().currentTempSession).toBeNull();
  });
});

describe("upsertChatSession（fork 后切换前置，真机缺陷修复）", () => {
  it("新会话 ⇒ 置顶插入且不丢既有项", () => {
    useTestStore.setState({ chatSessions: [makeSession("old-1") as never] });
    useTestStore
      .getState()
      .upsertChatSession(
        makeSession("fork-1", { title: "分支：源会话" }) as never,
      );

    const list = useTestStore.getState().chatSessions;
    expect(list.map((s) => s.id)).toEqual(["fork-1", "old-1"]);
    expect(list[0]!.title).toBe("分支：源会话");
  });

  it("已存在 ⇒ 原位合并（不重复、顺序不变）", () => {
    useTestStore.setState({
      chatSessions: [
        makeSession("s-1", { title: "旧标题" }) as never,
        makeSession("s-2") as never,
      ],
    });
    useTestStore
      .getState()
      .upsertChatSession(makeSession("s-1", { title: "新标题" }) as never);

    const list = useTestStore.getState().chatSessions;
    expect(list.map((s) => s.id)).toEqual(["s-1", "s-2"]);
    expect(list[0]!.title).toBe("新标题");
  });

  it("空列表 ⇒ 单条插入", () => {
    useTestStore.setState({ chatSessions: [] });
    useTestStore.getState().upsertChatSession(makeSession("only") as never);
    expect(useTestStore.getState().chatSessions.map((s) => s.id)).toEqual([
      "only",
    ]);
  });
});
