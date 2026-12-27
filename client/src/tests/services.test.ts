// 运行方式：bun run test（vitest）—— 勿用 bun test 直接跑。
// 本文件使用 vitest 专属 API（vi.mock / vi.stubGlobal），bun test 的 vi 兼容不完整会报
// "vi.stubGlobal is not a function"（client 测试唯一运行器为 vitest，见 client/package.json "test"）。
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  sessionService,
  normalizeMessageList,
  resetSessionListCache,
} from "../services/sessionService";
import { configService } from "../services/configService";
import { toolService } from "../services/toolService";
import { fileService } from "../services/fileService";
import { knowledgeService } from "../services/knowledgeService";
import { agentService } from "../services/agentService";
import { statsService } from "../services/statsService";
import {
  buildStreamFailureMessage,
  flushOutbox,
  isSessionGoneError,
} from "../services/chatService";

/**
 * Mock httpLegacy 使其始终抛异常，
 * 强制所有服务走内存回退路径（fallback），
 * 避免测试环境中实际运行的 backend 影响测试结果。
 */
vi.mock("../services/httpClient", () => ({
  httpLegacy: {
    get: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    post: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    put: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    delete: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    patch: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
  },
  http: {
    get: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    post: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    put: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    delete: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
    patch: vi.fn().mockRejectedValue(new Error("Mocked: no backend")),
  },
  setHttpTimeout: vi.fn((_ms: number) => 30000),
}));

// Mock fetch 确保 health check 不访问真实后端
vi.stubGlobal(
  "fetch",
  vi.fn().mockRejectedValue(new Error("Mocked: fetch failed")),
);

beforeEach(() => {
  vi.clearAllMocks();
  resetSessionListCache();
});

describe("SessionService (fallback)", () => {
  it("list throws when backend & Tauri unavailable（F-01：不再静默返回空列表）", async () => {
    // F-01 修复：HTTP 与 Tauri 均不可用时原实现静默返回空数组，被 loadChatSessions
    // 视作"权威空列表"→ 当前会话被误清空。改为与 create/delete/rename 一致的"上抛"，
    // 由调用方（loadChatSessions catch 分支保留现有会话）处理，而非伪装成合法空列表。
    await expect(sessionService.list()).rejects.toThrow(
      "获取会话列表失败：HTTP 与 Tauri 均不可用",
    );
  });

  it("有上次成功列表缓存时，HTTP/Tauri 均不可用回退缓存而非清空列表", async () => {
    const { http } = await import("../services/httpClient");
    const get = http.get as unknown as {
      mockResolvedValueOnce: (value: unknown) => void;
    };
    get.mockResolvedValueOnce({
      ok: true,
      data: [{ id: "cached-session", title: "缓存会话", metadata: {} }],
    });
    const first = await sessionService.list();
    expect(first.map((s) => s.id)).toEqual(["cached-session"]);

    const second = await sessionService.list();
    expect(second.map((s) => s.id)).toEqual(["cached-session"]);
  });

  it("create throws when backend & Tauri unavailable（W1：不再静默返回内存假会话）", async () => {
    // W1 修复：HTTP 与 Tauri 均不可用时原实现返回 local-* 内存假会话
    // （list() 返回空、刷新即失，UI 却显示"创建成功"）——改为显式抛错，
    // 由调用方展示失败。本测试守护该语义。
    await expect(sessionService.create("测试会话")).rejects.toThrow(
      "无法创建会话：后端服务不可用",
    );
  });

  it("switch returns a session", async () => {
    const session = await sessionService.switch("any-id");
    expect(session.id).toBe("any-id");
  });

  it("delete resolves successfully", async () => {
    await expect(sessionService.delete("any-id")).resolves.toBeUndefined();
  });

  it("rename resolves successfully", async () => {
    await expect(
      sessionService.rename("any-id", "新名称"),
    ).resolves.toBeUndefined();
  });

  it("getCurrent returns null", async () => {
    const current = await sessionService.getCurrent();
    expect(current).toBeNull();
  });
});

/**
 * N-39（2026-09-20）：`GET /v1/sessions/:id/messages` 返回**对象包装** `{ messages: [...] }`，
 * 而 `getMessages` 的对内契约是 `Message[]`。修复前直接 `return res.data`（类型断言掩盖）
 * 把对象当数组传给上游 ⇒ 4 个消费者全部受损：`setMessages` 抛 "messages is not iterable"
 * 并把聊天区清空、`importLegacyMessages` 的 `.map` 抛错、会话导出 `persisted.length > 0`
 * 恒 false（静默降级为内存快照）。本组测试守护该契约。
 */
describe("SessionService.getMessages 响应形态归一化（N-39）", () => {
  it("normalizeMessageList：对象包装 → 真数组", () => {
    const msgs = [{ id: "m1" }, { id: "m2" }];
    expect(normalizeMessageList({ messages: msgs })).toEqual(msgs);
  });

  it("normalizeMessageList：裸数组 → 原样返回", () => {
    const msgs = [{ id: "m1" }];
    expect(normalizeMessageList(msgs)).toEqual(msgs);
  });

  it("normalizeMessageList：异常形态 → 空数组且不抛错", () => {
    expect(normalizeMessageList(null)).toEqual([]);
    expect(normalizeMessageList(undefined)).toEqual([]);
    expect(normalizeMessageList({})).toEqual([]);
    expect(normalizeMessageList({ messages: "oops" })).toEqual([]);
  });

  it("getMessages：后端返回对象包装时，返回**可迭代的数组**（回归 N-39）", async () => {
    const { http } = await import("../services/httpClient");
    const msgs = [{ id: "m1", role: "user", content: "hi" }];
    vi.mocked(http.get).mockResolvedValueOnce({
      ok: true,
      data: { messages: msgs },
    });
    const result = await sessionService.getMessages("s1");
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("m1");
  });
});

describe("ConfigService (fallback)", () => {
  it("list returns empty object", async () => {
    const config = await configService.list();
    expect(config).toEqual({});
  });

  it("get returns null for unknown key", async () => {
    const value = await configService.get("nonexistent");
    expect(value).toBeNull();
  });

  it("set and get round-trip", async () => {
    await configService.set("theme", "dark");
    const value = await configService.get("theme");
    expect(value).toBe("dark");
  });

  it("set and list round-trip", async () => {
    await configService.set("lang", "zh");
    const all = await configService.list();
    expect(all.lang).toBe("zh");
  });

  it("overwrites existing value", async () => {
    await configService.set("key", "first");
    await configService.set("key", "second");
    const value = await configService.get("key");
    expect(value).toBe("second");
  });
});

describe("ToolService (fallback)", () => {
  it("list returns empty array", async () => {
    const tools = await toolService.list();
    expect(tools).toEqual([]);
  });

  it("execute returns fallback message", async () => {
    const result = await toolService.execute("test", {});
    expect(result).toHaveProperty("success", false);
    expect(result).toHaveProperty("error");
    expect(typeof (result as any).error).toBe("string");
  });
});

describe("FileService（HTTP 单一实现，F-05）", () => {
  // F-05（2026-10-28）：原「非 Tauri ⇒ fallback」分支让 listDir/listWorkspaces 静默返回 []，
  // 而 getFileStats 仍走真实 HTTP ⇒ /files 空态与统计同屏。改为统一走 HTTP：
  // 后端不可用时上抛真实错误，由页面展示错误态（不再伪装成空目录）。
  it("listDir 后端不可用时上抛（不再静默返回空数组）", async () => {
    await expect(fileService.listDir("/")).rejects.toThrow("无法列出目录内容");
  });

  it("readFile 后端不可用时上抛", async () => {
    await expect(fileService.readFile("/test.txt")).rejects.toThrow(
      "无法读取文件",
    );
  });
});

describe("KnowledgeService (backend unavailable)", () => {
  // KnowledgeService 为 HTTP-only（服务层职责边界：unwrap 失败即抛错），
  // 后端不可用时错误向上传播，由调用方（页面）展示错误状态。
  it("list throws when backend unavailable", async () => {
    await expect(knowledgeService.list()).rejects.toThrow("Mocked: no backend");
  });

  it("get throws when backend unavailable", async () => {
    await expect(knowledgeService.get("any-id")).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("delete throws when backend unavailable", async () => {
    await expect(knowledgeService.delete("any-id")).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("search throws when backend unavailable", async () => {
    await expect(knowledgeService.search("test")).rejects.toThrow(
      "Mocked: no backend",
    );
  });
});

describe("AgentService (backend unavailable)", () => {
  // 2026-12-03（Agent 治理 P0-3）：移除内存假成功兜底 —— 后端不可用时必须如实上抛，
  // 由页面展示错误，而不是返回 `status=completed` 的假任务。
  it("listTasks throws when backend unavailable", async () => {
    await expect(agentService.listTasks()).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("executeTask throws when backend unavailable", async () => {
    await expect(agentService.executeTask("test-task")).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("cancelTask throws when backend unavailable", async () => {
    await expect(agentService.cancelTask("any-id")).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("getTask throws when backend unavailable", async () => {
    await expect(agentService.getTask("any-id")).rejects.toThrow(
      "Mocked: no backend",
    );
  });

  it("getTaskState throws when backend unavailable", async () => {
    await expect(agentService.getTaskState("any-id")).rejects.toThrow(
      "Mocked: no backend",
    );
  });
});

describe("StatsService (fallback)", () => {
  it("getDashboardStats returns offline state", async () => {
    const stats = await statsService.getDashboardStats();
    expect(stats.backend.running).toBe(false);
    expect(stats.models).toBe(0);
    expect(stats.tools).toBe(0);
    expect(stats.sessions).toBe(0);
  });
});

describe("buildStreamFailureMessage（§13.9 报错语义拆分）", () => {
  it("消息已落盘：提示可直接重新发送", () => {
    const msg = buildStreamFailureMessage(true, "尚未产生内容");
    expect(msg).toContain("连接已断开，且无可用检查点");
    expect(msg).toContain("您的消息已保存");
    expect(msg).toContain("可直接重新发送");
    expect(msg).not.toContain("自动补发");
  });

  it("消息未落盘：提示 outbox 网络恢复后自动补发", () => {
    const msg = buildStreamFailureMessage(false, "尚未产生内容");
    expect(msg).toContain("网络恢复后将自动补发");
    expect(msg).toContain("无需重复发送");
    expect(msg).not.toContain("重新发送以继续");
  });

  it("保留已生成内容进度统计", () => {
    const msg = buildStreamFailureMessage(
      true,
      "已生成 123 字符内容、完成 1 次工具调用",
    );
    expect(msg).toContain("已生成 123 字符内容");
    expect(msg).toContain("完成 1 次工具调用");
  });
});

describe("outbox 404 终态化（TB-14：会话已被外部进程删除）", () => {
  const OUTBOX_KEY = "liri-chat-outbox-v1";
  const entry = {
    id: "m-gone-1",
    sessionId: "sess-gone",
    message: {
      id: "m-gone-1",
      role: "user",
      content: "hello",
      timestamp: 1,
      session_id: "sess-gone",
    },
    queuedAt: 1,
  };

  it("isSessionGoneError 只识别 404，不误吞网络错误", () => {
    expect(isSessionGoneError({ statusCode: 404 })).toBe(true);
    expect(isSessionGoneError(new Error("Request failed"))).toBe(false);
    expect(isSessionGoneError(undefined)).toBe(false);
  });

  it("补发遇 404 ⇒ 丢弃该条；遇其他错误 ⇒ 保留待重试", async () => {
    const prevFetch = globalThis.fetch;
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify([entry]));
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 404,
          json: async () => ({ message: "Session not found" }),
        }),
      );
      await flushOutbox();
      // 终态：不再保留（原实现按"网络问题"保留 ⇒ 每次联网/启动无限重试）
      expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();

      localStorage.setItem(OUTBOX_KEY, JSON.stringify([entry]));
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("network down")),
      );
      await flushOutbox();
      expect(localStorage.getItem(OUTBOX_KEY)).not.toBeNull();
    } finally {
      vi.stubGlobal("fetch", prevFetch);
      localStorage.removeItem(OUTBOX_KEY);
    }
  });
});
