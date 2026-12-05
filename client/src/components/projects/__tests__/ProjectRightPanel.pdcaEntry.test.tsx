/**
 * 项目右栏「编排」入口的组件回归（方案 §7.3）。
 *
 * 覆盖：
 * - 无活跃编排 ⇒ 「新建编排」；
 * - 有活跃主链 ⇒ 「查看编排」且不触发新启动；
 * - 严格查询失败 ⇒ fail-closed（提示 + 不开弹窗）；
 * - 目标会话流式中 ⇒ 按钮禁用；
 * - 提交失败 ⇒ 弹窗不关闭并展示错误；
 * - 提交成功 ⇒ 关闭弹窗并刷新列表。
 *
 * 只验证入口行为，子面板与 PDCA 详情全部 stub，避免把无关渲染耦合进来。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const i18n = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock("react-i18next", () => ({
  // t 必须是**稳定引用**：ProjectRightPanel 的轮询 effect 依赖 t，
  // 每次 render 新建 t 会造成 effect→setState→render 的无限循环。
  useTranslation: () => ({ t: i18n.t }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const state = vi.hoisted(() => ({
  root: {
    worktrees: {} as Record<string, unknown>,
    currentSessionId: null as string | null,
    chatSessions: [] as Array<Record<string, unknown>>,
  },
  chat: {
    streamControllers: {} as Record<string, unknown>,
    pausedStreams: {} as Record<string, unknown>,
    messages: [] as Array<Record<string, unknown>>,
  },
  planTask: { tasks: {} as Record<string, unknown> },
  orchestration: {
    timeline: [] as Array<Record<string, unknown>>,
    latest: null as Record<string, unknown> | null,
    replay: vi.fn(),
  },
}));

vi.mock("@/stores/root-store", () => ({
  useRootStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(state.root),
    {
      getState: () => state.root,
      // 其他模块（sessionStore）在导入期订阅 root store；测试里无需真实通知
      subscribe: () => () => {},
    },
  ),
}));
vi.mock("@/stores/chat", () => ({
  useChatStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(state.chat),
    { getState: () => state.chat },
  ),
}));
vi.mock("@/stores/planTaskStore", () => ({
  usePlanTaskStore: Object.assign(() => undefined, {
    getState: () => state.planTask,
  }),
}));
vi.mock("@/stores/orchestrationStore", () => ({
  useOrchestrationStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(state.orchestration),
    { getState: () => state.orchestration },
  ),
}));

const pdca = vi.hoisted(() => ({
  list: vi.fn(),
  listStrict: vi.fn(),
  start: vi.fn(),
}));
vi.mock("@/services/planService", () => ({ pdcaService: pdca }));

const session = vi.hoisted(() => ({
  ensureProjectSession: vi.fn(),
  createProjectOrchestrationSession: vi.fn(),
}));
vi.mock("@/utils/projectSession", () => session);

vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("@/components/ChatArea/taskCardSnapshot", () => ({
  findLatestTaskCard: () => null,
}));

vi.mock("@/components/project/ProjectMaterialsPanel", () => ({
  ProjectMaterialsPanel: () => null,
}));
vi.mock("@/components/project/ProjectDeliverablesPanel", () => ({
  ProjectDeliverablesPanel: () => null,
}));
vi.mock("@/components/project/ProjectHistoryPanel", () => ({
  ProjectHistoryPanel: () => null,
}));
vi.mock("@/components/views/PlansPanel", () => ({ default: () => null }));
vi.mock("@/components/Agent/PdcaPipeline", () => ({ default: () => null }));
vi.mock("@/components/Agent/OrchestrationLivePanel", () => ({
  default: () => null,
}));
// 弹窗只保留行为面（open / error / 确认），避免测试耦合 Radix 的 portal。
vi.mock("@/components/projects/ProjectPdcaStartDialog", () => ({
  ProjectPdcaStartDialog: (props: {
    open: boolean;
    error: string | null;
    onConfirm: () => void;
  }) =>
    props.open ? (
      <div data-testid="start-dialog">
        {props.error ? <p data-testid="dialog-error">{props.error}</p> : null}
        <button onClick={props.onConfirm}>confirm</button>
      </div>
    ) : null,
}));

import { ProjectRightPanel } from "../ProjectRightPanel";

beforeEach(() => {
  state.root.worktrees = {
    p1: { id: "p1", name: "项目A", status: "active" },
  };
  state.root.currentSessionId = "cur";
  state.root.chatSessions = [
    { id: "cur", projectId: "p1", updatedAt: "2026-01-01T00:00:00Z" },
  ];
  state.chat.streamControllers = {};
  state.chat.pausedStreams = {};
  state.chat.messages = [];
  state.planTask.tasks = {};
  state.orchestration.timeline = [];
  state.orchestration.latest = null;
  state.orchestration.replay.mockClear();
  pdca.list.mockReset().mockResolvedValue({ items: [], total: 0 });
  pdca.listStrict.mockReset().mockResolvedValue({ ok: true, items: [] });
  pdca.start.mockReset().mockResolvedValue({ ok: true, taskId: "pdca_new" });
  session.createProjectOrchestrationSession
    .mockReset()
    .mockResolvedValue("sess_new");
  session.ensureProjectSession.mockReset().mockResolvedValue("sess_new");
});

async function renderOnOrchestrationTab() {
  render(<ProjectRightPanel selectedProjectId="p1" />);
  fireEvent.click(screen.getByText("projects.tabOrchestration"));
  await waitFor(() => expect(pdca.list).toHaveBeenCalled());
}

describe("项目页编排入口（方案 §7.3）", () => {
  it("无活跃编排 ⇒ 显示「新建编排」", async () => {
    await renderOnOrchestrationTab();
    expect(screen.getByText("projects.pdcaNew")).toBeTruthy();
  });

  it("有活跃主链 ⇒ 显示「查看编排」，点击不触发新启动", async () => {
    pdca.list.mockResolvedValue({
      items: [{ taskId: "pdca_root", phase: "execute", sessionId: "cur" }],
      total: 1,
    });
    await renderOnOrchestrationTab();
    await waitFor(() =>
      expect(screen.getByText("projects.pdcaViewRunning")).toBeTruthy(),
    );

    fireEvent.click(screen.getByText("projects.pdcaViewRunning"));
    expect(pdca.listStrict).not.toHaveBeenCalled();
    expect(pdca.start).not.toHaveBeenCalled();
  });

  it("严格查询失败 ⇒ fail-closed：提示且不打开弹窗", async () => {
    pdca.listStrict.mockResolvedValue({ ok: false });
    await renderOnOrchestrationTab();

    fireEvent.click(screen.getByText("projects.pdcaNew"));
    await waitFor(() =>
      expect(screen.getByText("projects.pdcaUnknownState")).toBeTruthy(),
    );
    expect(screen.queryByTestId("start-dialog")).toBeNull();
  });

  it("目标会话流式中 ⇒ 按钮禁用并提示原因", async () => {
    state.chat.streamControllers = { cur: {} };
    await renderOnOrchestrationTab();

    const button = screen.getByText("projects.pdcaNew").closest("button");
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute("title")).toBe(
      "projects.pdcaStreamingBlocked",
    );
  });

  it("项目已完成 ⇒ 按钮禁用并提示原因", async () => {
    state.root.worktrees = {
      p1: { id: "p1", name: "项目A", status: "completed" },
    };
    await renderOnOrchestrationTab();

    const button = screen.getByText("projects.pdcaNew").closest("button");
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute("title")).toBe(
      "projects.pdcaCompletedBlocked",
    );
  });

  it("项目已完成但仍有活跃编排 ⇒ 转为「查看」并给异常兜底提示", async () => {
    state.root.worktrees = {
      p1: { id: "p1", name: "项目A", status: "completed" },
    };
    pdca.list.mockResolvedValue({
      items: [{ taskId: "pdca_root", phase: "execute", sessionId: "cur" }],
      total: 1,
    });
    await renderOnOrchestrationTab();

    await waitFor(() =>
      expect(screen.getByText("projects.pdcaViewRunning")).toBeTruthy(),
    );
    expect(screen.getByText("projects.pdcaCompletedRunning")).toBeTruthy();
    const button = screen.getByText("projects.pdcaViewRunning").closest("button");
    expect(button?.disabled).toBe(false);
  });

  it("提交失败 ⇒ 弹窗不关闭并展示具体错误", async () => {
    pdca.start.mockResolvedValue({ ok: false, error: "boom" });
    await renderOnOrchestrationTab();

    fireEvent.click(screen.getByText("projects.pdcaNew"));
    await waitFor(() =>
      expect(screen.getByTestId("start-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() =>
      expect(screen.getByTestId("dialog-error").textContent).toBe("boom"),
    );
    expect(screen.getByTestId("start-dialog")).toBeTruthy();
    expect(pdca.start).toHaveBeenCalledWith("项目A", "sess_new", {
      projectId: "p1",
    });
  });

  it("提交成功 ⇒ 关闭弹窗并刷新列表", async () => {
    await renderOnOrchestrationTab();
    const listCallsBefore = pdca.list.mock.calls.length;

    fireEvent.click(screen.getByText("projects.pdcaNew"));
    await waitFor(() =>
      expect(screen.getByTestId("start-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() =>
      expect(screen.queryByTestId("start-dialog")).toBeNull(),
    );
    expect(pdca.start).toHaveBeenCalledWith("项目A", "sess_new", {
      projectId: "p1",
    });
    await waitFor(() =>
      expect(pdca.list.mock.calls.length).toBeGreaterThan(listCallsBefore),
    );
  });

  it("会话创建失败 ⇒ 弹窗保留并提示，不调用启动接口", async () => {
    session.createProjectOrchestrationSession.mockResolvedValue(null);
    await renderOnOrchestrationTab();

    fireEvent.click(screen.getByText("projects.pdcaNew"));
    await waitFor(() =>
      expect(screen.getByTestId("start-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() =>
      expect(screen.getByTestId("dialog-error").textContent).toBe(
        "projects.pdcaSessionCreateFailed",
      ),
    );
    expect(screen.getByTestId("start-dialog")).toBeTruthy();
    expect(pdca.start).not.toHaveBeenCalled();
  });
});
