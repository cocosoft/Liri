/**
 * F-16 / F-16b 回归锁：项目首会话创建不重复。
 *
 * 对应 `.trae/specs/项目模块前端优化方案.md` §六 回归清单
 * 「首会话自动创建不产生重复 `对话 1`（F-16/F-16b 行为不变）」。
 *
 * 锁定三件事：
 *  ① 同一项目并发调用 `ensureProjectSession` ⇒ 只建一条会话（模块级在飞去重）；
 *  ② 已存在「只绑 projectId」的会话 ⇒ 不新建（F-22 口径，`sessionBelongsToProject`）；
 *  ③ 创建失败返回 null，且去重状态被清理 ⇒ 下次调用可重试（不永久卡死）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  chatSessions: [] as Array<Record<string, unknown>>,
  currentSessionId: null as string | null,
  enterModule: vi.fn(),
  switchWorkspace: vi.fn(async () => {}),
  switchChatSession: vi.fn(async () => {}),
  createChatSession: vi.fn(async (title: string, _opts?: unknown) => {
    const session = {
      id: `sess_${state.chatSessions.length + 1}`,
      title,
      projectId: "proj_1_a",
      updatedAt: new Date().toISOString(),
    };
    state.chatSessions.push(session);
    state.currentSessionId = session.id;
    return session;
  }),
  clearMessages: vi.fn(async () => {}),
}));

vi.mock("@/stores/root-store", () => ({
  useRootStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(state),
    { getState: () => state, subscribe: () => () => {} },
  ),
}));

vi.mock("@/stores/chat/chatCoordinator", () => ({
  chatCoordinator: { clearMessages: state.clearMessages },
}));

const { ensureProjectSession, createProjectSession } = await import(
  "@/utils/projectSession"
);

const PROJECT_ID = "proj_1_a";

beforeEach(() => {
  state.chatSessions.length = 0;
  state.currentSessionId = null;
  state.enterModule.mockClear();
  state.switchWorkspace.mockClear();
  state.switchChatSession.mockClear();
  state.createChatSession.mockClear();
  state.clearMessages.mockClear();
});

describe("ensureProjectSession（F-16 / F-16b）", () => {
  it("并发调用只创建一条会话，且两次返回同一 id", async () => {
    const [a, b] = await Promise.all([
      ensureProjectSession({ projectId: PROJECT_ID, projectName: "p" }),
      ensureProjectSession({ projectId: PROJECT_ID, projectName: "p" }),
    ]);

    expect(state.createChatSession).toHaveBeenCalledTimes(1);
    expect(state.createChatSession).toHaveBeenCalledWith("对话 1");
    expect(a).toBe("sess_1");
    expect(b).toBe("sess_1");
    expect(state.chatSessions).toHaveLength(1);
  });

  it("已存在只绑 projectId 的会话 ⇒ 不新建（F-22 口径）", async () => {
    state.chatSessions.push({
      id: "sess_existing",
      title: "旧会话",
      projectId: PROJECT_ID,
      updatedAt: new Date().toISOString(),
    });

    const id = await ensureProjectSession({
      projectId: PROJECT_ID,
      projectName: "p",
    });

    expect(id).toBe("sess_existing");
    expect(state.createChatSession).not.toHaveBeenCalled();
  });

  it("创建失败 ⇒ 返回 null，且去重状态清理后可重试", async () => {
    state.createChatSession.mockImplementationOnce(async () => {
      throw new Error("network down");
    });

    const failed = await ensureProjectSession({
      projectId: PROJECT_ID,
      projectName: "p",
    });
    expect(failed).toBeNull();

    const retried = await ensureProjectSession({
      projectId: PROJECT_ID,
      projectName: "p",
    });
    expect(retried).toBe("sess_1");
    expect(state.createChatSession).toHaveBeenCalledTimes(2);
  });
});

describe("createProjectSession（Phase 0.E：项目会话统一走 /v1/sessions）", () => {
  it("先进入项目上下文，再创建带 workMode 的会话并返回 id", async () => {
    const id = await createProjectSession({
      projectId: PROJECT_ID,
      projectName: "项目",
      title: "规划会话",
      workMode: "plan",
    });

    expect(state.enterModule).toHaveBeenCalledWith({
      moduleType: "project",
      projectId: PROJECT_ID,
      projectName: "项目",
    });
    expect(state.switchWorkspace).toHaveBeenCalledWith(PROJECT_ID);
    expect(state.createChatSession).toHaveBeenCalledWith("规划会话", {
      workMode: "plan",
    });
    expect(id).toBe("sess_1");
  });

  it("创建失败返回 null（不抛给调用方，调用方已有错误提示/日志路径）", async () => {
    state.createChatSession.mockImplementationOnce(async () => {
      throw new Error("network down");
    });

    const id = await createProjectSession({
      projectId: PROJECT_ID,
      projectName: "项目",
      title: "执行会话",
      workMode: "do",
    });

    expect(id).toBeNull();
  });
});
