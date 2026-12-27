/**
 * Agent 任务详情日志与终态轮询（issue #275）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { AgentTask } from "../types";
import { agentService } from "../services/agentService";
import { useAgentListStore } from "../stores/agent/agent-list.slice";
import { useAgentDetailStore } from "../stores/agent/agent-config.slice";
import AgentPage from "../components/views/AgentPage";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-detail-1",
    name: "详情任务",
    status: "completed",
    created_at: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  useAgentListStore.setState({
    tasks: [],
    isLoading: false,
    error: null,
    taskProgress: null,
  });
  useAgentDetailStore.setState({ selectedTask: null, taskLogs: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentDetailStore 日志请求乱序防护（issue #275）", () => {
  it("旧任务日志晚返回时不覆盖新任务日志", async () => {
    let resolveA!: (logs: string[]) => void;
    let resolveB!: (logs: string[]) => void;
    vi.spyOn(agentService, "getTaskLogs")
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveB = resolve;
          }),
      );

    const a = useAgentDetailStore.getState().getTaskLogs("task-a");
    const b = useAgentDetailStore.getState().getTaskLogs("task-b");
    resolveB(["B 日志"]);
    await b;
    resolveA(["A 日志"]);
    await a;

    expect(useAgentDetailStore.getState().taskLogs).toEqual(["B 日志"]);
  });

  it("selectTask(null) 清空日志", () => {
    useAgentDetailStore.setState({
      selectedTask: makeTask(),
      taskLogs: ["旧日志"],
    });
    useAgentDetailStore.getState().selectTask(null);
    expect(useAgentDetailStore.getState().taskLogs).toEqual([]);
  });
});

describe("AgentPage 详情日志与终态轮询（issue #275）", () => {
  it("展开任务时加载并展示日志", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    const logsSpy = vi
      .spyOn(agentService, "getTaskLogs")
      .mockResolvedValue(["日志行-1", "日志行-2"]);
    vi.spyOn(agentService, "getTask").mockResolvedValue({
      agentId: task.id,
      state: "completed",
      progress: 100,
      message: "done",
    });
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("详情任务")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("详情任务"));

    await waitFor(() => expect(logsSpy).toHaveBeenCalledWith(task.id));
    await waitFor(() =>
      expect(screen.getByText("日志行-1")).toBeInTheDocument(),
    );
    expect(screen.getByText("日志行-2")).toBeInTheDocument();
  });

  it("终态任务展开后不持续轮询进度", async () => {
    const task = makeTask({ status: "completed" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    vi.spyOn(agentService, "getTaskLogs").mockResolvedValue([]);
    const progressSpy = vi.spyOn(agentService, "getTask").mockResolvedValue({
      agentId: task.id,
      state: "completed",
      progress: 100,
      message: "done",
    });
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("详情任务")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("详情任务"));
    await waitFor(() => expect(progressSpy).toHaveBeenCalledTimes(1));

    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(progressSpy).toHaveBeenCalledTimes(1);
  });

  it("日志加载失败显示提示，重新加载成功清除（issue #617）", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    const logsSpy = vi
      .spyOn(agentService, "getTaskLogs")
      .mockRejectedValueOnce(new Error("logs failed"))
      .mockResolvedValueOnce(["恢复日志"]);
    vi.spyOn(agentService, "getTask").mockResolvedValue({
      agentId: task.id,
      state: "completed",
      progress: 100,
      message: "done",
    });
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("详情任务")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("详情任务"));
    expect(await screen.findByText(/日志加载失败/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("详情任务"));
    fireEvent.click(screen.getByText("详情任务"));
    await waitFor(() =>
      expect(screen.getByText("恢复日志")).toBeInTheDocument(),
    );
    expect(screen.queryByText(/日志加载失败/)).toBeNull();
    expect(logsSpy).toHaveBeenCalledTimes(2);
  });

  it("展开任务从列表消失后停止轮询并清理展开（issue #677）", async () => {
    const running = makeTask({
      id: "task-missing-1",
      name: "消失任务",
      status: "running",
    });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([running]);
    vi.spyOn(agentService, "getTaskLogs").mockResolvedValue([]);
    const progressSpy = vi
      .spyOn(agentService, "getTask")
      .mockResolvedValue({
        agentId: running.id,
        state: "running",
        progress: 50,
        message: "running",
      });
    useAgentListStore.setState({ tasks: [running] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("消失任务")).toBeTruthy());
    fireEvent.click(screen.getByText("消失任务"));
    await waitFor(() => expect(progressSpy).toHaveBeenCalledTimes(1));

    useAgentListStore.setState({ tasks: [] });
    await waitFor(() => expect(screen.queryByText("消失任务")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(progressSpy).toHaveBeenCalledTimes(1);

    useAgentListStore.setState({ tasks: [running] });
    await waitFor(() => expect(screen.getByText("消失任务")).toBeTruthy());
    expect(screen.queryByText("实时进度")).toBeNull();
  });

  it("展开的失联任务恢复后重新拉取进度并轮询（issue #839）", async () => {
    const lost = makeTask({
      id: "task-lost-recover",
      name: "失联恢复",
      status: "lost",
    });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([lost]);
    let getTaskCalls = 0;
    const getTaskSpy = vi
      .spyOn(agentService, "getTask")
      .mockImplementation(async () => {
        getTaskCalls += 1;
        return getTaskCalls === 1
          ? {
              agentId: lost.id,
              state: "lost",
              progress: 100,
              message: "lost-progress",
            }
          : {
              agentId: lost.id,
              state: "pending",
              progress: 5,
              message: "pending-progress",
            };
      });
    vi.spyOn(agentService, "getTaskLogs").mockResolvedValue([]);
    vi.spyOn(agentService, "recoverTask").mockResolvedValue({
      success: true,
      taskId: lost.id,
    });
    useAgentListStore.setState({ tasks: [lost] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("失联恢复")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("失联恢复"));
    await waitFor(() =>
      expect(screen.getByText("lost-progress")).toBeInTheDocument(),
    );
    expect(getTaskSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() =>
      expect(useAgentListStore.getState().tasks[0]?.status).toBe("pending"),
    );
    await waitFor(
      () => expect(screen.getByText("pending-progress")).toBeInTheDocument(),
      { timeout: 2000 },
    );
    expect(getTaskSpy).toHaveBeenCalledTimes(2);
  });

  it("运行中任务进入终态后刷新日志", async () => {
    const running = makeTask({ status: "running" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([running]);
    const logsSpy = vi
      .spyOn(agentService, "getTaskLogs")
      .mockResolvedValueOnce(["运行中日志"])
      .mockResolvedValueOnce(["终态日志"]);
    const progressSpy = vi.spyOn(agentService, "getTask").mockResolvedValue({
      agentId: running.id,
      state: "running",
      progress: 50,
      message: "running",
    });
    useAgentListStore.setState({ tasks: [running] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("详情任务")).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("详情任务"));
    await waitFor(() =>
      expect(screen.getByText("运行中日志")).toBeInTheDocument(),
    );
    expect(logsSpy).toHaveBeenCalledTimes(1);

    useAgentListStore.setState({
      tasks: [{ ...running, status: "completed" }],
    });

    await waitFor(
      () => expect(screen.getByText("终态日志")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(logsSpy).toHaveBeenCalledTimes(2);
    expect(progressSpy).toHaveBeenCalledTimes(2);
  });
});
