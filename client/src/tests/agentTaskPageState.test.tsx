/**
 * Agent 任务页轮询与提交状态（issue #234）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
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
import AgentPage from "../components/views/AgentPage";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    name: "测试任务",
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Agent 任务列表轮询状态（issue #234）", () => {
  it("静默轮询不置 isLoading，非静默加载仍显示 loading", async () => {
    let resolveList!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks").mockReturnValue(
      new Promise<AgentTask[]>((resolve) => {
        resolveList = resolve;
      }),
    );

    const silentPromise = useAgentListStore
      .getState()
      .loadTasks({ silent: true });
    expect(useAgentListStore.getState().isLoading).toBe(false);
    resolveList([]);
    await silentPromise;
    expect(useAgentListStore.getState().isLoading).toBe(false);

    let resolveManual!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks").mockReturnValue(
      new Promise<AgentTask[]>((resolve) => {
        resolveManual = resolve;
      }),
    );
    const manualPromise = useAgentListStore.getState().loadTasks();
    expect(useAgentListStore.getState().isLoading).toBe(true);
    resolveManual([]);
    await manualPromise;
    expect(useAgentListStore.getState().isLoading).toBe(false);
  });

  it("静默轮询成功清除已有错误（issue #1043）", async () => {
    useAgentListStore.setState({ error: "existing error" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([
      makeTask({ id: "task-polled" }),
    ]);

    await useAgentListStore.getState().loadTasks({ silent: true });

    expect(useAgentListStore.getState().tasks).toHaveLength(1);
    expect(useAgentListStore.getState().error).toBeNull();
  });

  it("静默轮询失败时保留已有错误提示", async () => {
    useAgentListStore.setState({ error: "existing error" });
    vi.spyOn(agentService, "listTasks").mockRejectedValue(
      new Error("network down"),
    );

    await useAgentListStore.getState().loadTasks({ silent: true });

    expect(useAgentListStore.getState().error).toBe("existing error");
  });

  it("静默轮询失败不写入全局 error（issue #479）", async () => {
    useAgentListStore.setState({ error: null });
    vi.spyOn(agentService, "listTasks").mockRejectedValue(
      new Error("network down"),
    );

    await useAgentListStore.getState().loadTasks({ silent: true });

    expect(useAgentListStore.getState().error).toBeNull();
  });

  it("非静默加载失败仍写入 error（issue #479）", async () => {
    useAgentListStore.setState({ error: null });
    vi.spyOn(agentService, "listTasks").mockRejectedValue(
      new Error("network down"),
    );

    await useAgentListStore.getState().loadTasks();

    expect(useAgentListStore.getState().error).toContain("network down");
  });

  it("executeTask 返回成功/失败结果", async () => {
    const task = makeTask();
    const executeSpy = vi
      .spyOn(agentService, "executeTask")
      .mockResolvedValueOnce(task);

    const ok = await useAgentListStore.getState().executeTask("任务");
    expect(ok).toBe(true);
    expect(useAgentListStore.getState().tasks[0]?.id).toBe(task.id);

    executeSpy.mockRejectedValueOnce(new Error("boom"));
    const failed = await useAgentListStore.getState().executeTask("任务2");
    expect(failed).toBe(false);
    expect(useAgentListStore.getState().tasks).toHaveLength(1);
    expect(useAgentListStore.getState().error).toContain("boom");
  });
});

describe("Agent 任务进度轮询错误处理（issue #522）", () => {
  it("进度查询失败不写入 error 且清空对应 taskProgress", async () => {
    useAgentListStore.setState({
      error: null,
      taskProgress: {
        agentId: "task-1",
        state: "running",
        progress: 50,
        message: "running",
      },
    });
    vi.spyOn(agentService, "getTask").mockRejectedValue(
      new Error("progress failed"),
    );

    const result = await useAgentListStore
      .getState()
      .getTaskProgress("task-1");

    expect(result).toBeNull();
    expect(useAgentListStore.getState().error).toBeNull();
    expect(useAgentListStore.getState().taskProgress).toBeNull();
  });

  it("已有错误时进度失败不覆盖既有 error", async () => {
    useAgentListStore.setState({ error: "existing error", taskProgress: null });
    vi.spyOn(agentService, "getTask").mockRejectedValue(
      new Error("progress failed"),
    );

    await useAgentListStore.getState().getTaskProgress("task-1");

    expect(useAgentListStore.getState().error).toBe("existing error");
  });

  it("旧进度响应晚返回时不覆盖新任务进度（issue #803）", async () => {
    let resolveA!: (progress: {
      agentId: string;
      state: string;
      progress: number;
      message: string;
    }) => void;
    let resolveB!: (progress: {
      agentId: string;
      state: string;
      progress: number;
      message: string;
    }) => void;
    vi.spyOn(agentService, "getTask").mockImplementation(
      (id: string) =>
        new Promise((resolve) => {
          if (id === "task-a") resolveA = resolve;
          else resolveB = resolve;
        }),
    );

    const a = useAgentListStore.getState().getTaskProgress("task-a");
    const b = useAgentListStore.getState().getTaskProgress("task-b");
    resolveB({
      agentId: "task-b",
      state: "running",
      progress: 60,
      message: "b",
    });
    await b;
    resolveA({
      agentId: "task-a",
      state: "running",
      progress: 10,
      message: "a",
    });
    await a;

    expect(useAgentListStore.getState().taskProgress?.agentId).toBe("task-b");
  });

  it("旧进度请求失败不清空新任务进度（issue #803）", async () => {
    let rejectA!: (error: Error) => void;
    let resolveB!: (progress: {
      agentId: string;
      state: string;
      progress: number;
      message: string;
    }) => void;
    vi.spyOn(agentService, "getTask").mockImplementation(
      (id: string) =>
        new Promise((resolve, reject) => {
          if (id === "task-a") rejectA = reject;
          else resolveB = resolve;
        }),
    );

    const a = useAgentListStore.getState().getTaskProgress("task-a");
    const b = useAgentListStore.getState().getTaskProgress("task-b");
    resolveB({
      agentId: "task-b",
      state: "running",
      progress: 60,
      message: "b",
    });
    await b;
    rejectA(new Error("old progress failed"));
    await a;

    expect(useAgentListStore.getState().taskProgress?.agentId).toBe("task-b");
    expect(useAgentListStore.getState().error).toBeNull();
  });

  it("进度查询成功更新 taskProgress 且不触碰既有 error", async () => {
    const progress = {
      agentId: "task-1",
      state: "completed",
      progress: 100,
      message: "done",
    };
    useAgentListStore.setState({ error: "existing error", taskProgress: null });
    vi.spyOn(agentService, "getTask").mockResolvedValue(progress);

    await useAgentListStore.getState().getTaskProgress("task-1");

    expect(useAgentListStore.getState().taskProgress).toEqual(progress);
    expect(useAgentListStore.getState().error).toBe("existing error");
  });
});

describe("AgentPage Enter 快捷执行守卫（issue #651）", () => {
  it("列表加载中按 Enter 不执行任务，加载完成后可执行", async () => {
    let resolveList!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks").mockReturnValue(
      new Promise<AgentTask[]>((resolve) => {
        resolveList = resolve;
      }),
    );
    const executeSpy = vi
      .spyOn(agentService, "executeTask")
      .mockResolvedValue(makeTask());

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "加载中任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(executeSpy).not.toHaveBeenCalled();

    resolveList([]);
    await waitFor(() =>
      expect(useAgentListStore.getState().isLoading).toBe(false),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
  });
});

describe("AgentPage Enter 输入法组合守卫（issue #1189）", () => {
  it("输入法组合期间按 Enter 不提交，普通 Enter 正常提交", async () => {
    vi.spyOn(agentService, "listTasks").mockResolvedValue([]);
    const executeSpy = vi
      .spyOn(agentService, "executeTask")
      .mockResolvedValue(makeTask());
    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("暂无任务")).toBeInTheDocument(),
    );
    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "组合输入任务" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(executeSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
  });
});

describe("Agent 任务列表加载竞态（issue #815）", () => {
  it("旧列表响应晚返回不覆盖新列表，且 loading 收敛", async () => {
    let resolveOld!: (tasks: AgentTask[]) => void;
    let resolveNew!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks")
      .mockImplementationOnce(
        () =>
          new Promise<AgentTask[]>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentTask[]>((resolve) => {
            resolveNew = resolve;
          }),
      );

    const oldRequest = useAgentListStore.getState().loadTasks();
    const newRequest = useAgentListStore
      .getState()
      .loadTasks({ silent: true });
    resolveNew([makeTask({ id: "task-new" })]);
    await newRequest;
    expect(useAgentListStore.getState().isLoading).toBe(false);
    resolveOld([makeTask({ id: "task-old" })]);
    await oldRequest;

    expect(useAgentListStore.getState().tasks[0]?.id).toBe("task-new");
    expect(useAgentListStore.getState().isLoading).toBe(false);
  });

  it("旧列表请求失败晚返回不写入错误", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks")
      .mockImplementationOnce(
        () =>
          new Promise<AgentTask[]>((_resolve, reject) => {
            rejectOld = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<AgentTask[]>((resolve) => {
            resolveNew = resolve;
          }),
      );

    const oldRequest = useAgentListStore.getState().loadTasks();
    const newRequest = useAgentListStore
      .getState()
      .loadTasks({ silent: true });
    resolveNew([makeTask({ id: "task-new" })]);
    await newRequest;
    rejectOld(new Error("old list failed"));
    await oldRequest;

    expect(useAgentListStore.getState().error).toBeNull();
    expect(useAgentListStore.getState().tasks[0]?.id).toBe("task-new");
  });
});

describe("Agent 任务本地写与列表加载竞态（issue #838）", () => {
  it("在途旧列表响应不覆盖新执行任务", async () => {
    let resolveList!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks").mockImplementationOnce(
      () =>
        new Promise<AgentTask[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    const newTask = makeTask({ id: "task-new", name: "新任务" });
    vi.spyOn(agentService, "executeTask").mockResolvedValue(newTask);
    useAgentListStore.setState({ tasks: [], isLoading: false });

    const loadPromise = useAgentListStore
      .getState()
      .loadTasks({ silent: true });
    await useAgentListStore
      .getState()
      .executeTask("新任务", { runInBackground: true });
    resolveList([makeTask({ id: "task-old", name: "旧任务" })]);
    await loadPromise;

    const tasks = useAgentListStore.getState().tasks;
    expect(tasks.some((t) => t.id === "task-new")).toBe(true);
  });

  it("在途旧列表响应不复活已删除任务", async () => {
    const task = makeTask({ id: "task-del", name: "待删除" });
    useAgentListStore.setState({ tasks: [task], isLoading: false });
    let resolveList!: (tasks: AgentTask[]) => void;
    vi.spyOn(agentService, "listTasks").mockImplementationOnce(
      () =>
        new Promise<AgentTask[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    vi.spyOn(agentService, "deleteTask").mockResolvedValue(undefined);

    const loadPromise = useAgentListStore
      .getState()
      .loadTasks({ silent: true });
    await useAgentListStore.getState().deleteTask(task.id);
    resolveList([task]);
    await loadPromise;

    expect(useAgentListStore.getState().tasks).toHaveLength(0);
  });
});

describe("AgentPage 执行同一 tick 防重（issue #802）", () => {
  it("同一 tick 双击执行只提交一次，完成后可再次执行", async () => {
    vi.spyOn(agentService, "listTasks").mockResolvedValue([]);
    let resolveFirst!: (task: AgentTask) => void;
    const executeSpy = vi
      .spyOn(agentService, "executeTask")
      .mockImplementationOnce(
        () =>
          new Promise<AgentTask>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(makeTask());

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("暂无任务")).toBeInTheDocument(),
    );
    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "防重任务" } });
    const submit = screen.getByRole("button", { name: "执行" });
    act(() => {
      submit.click();
      submit.click();
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(submit).toBeDisabled();

    resolveFirst(makeTask());
    await waitFor(() =>
      expect(useAgentListStore.getState().tasks).toHaveLength(1),
    );

    fireEvent.change(input, { target: { value: "第二个任务" } });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "执行" }));
    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));
  });
});

describe("AgentPage 执行成功保留新输入（issue #903）", () => {
  it("执行成功后不覆盖用户在等待期间改写的输入", async () => {
    vi.spyOn(agentService, "listTasks").mockResolvedValue([]);
    let resolveExecute!: (task: AgentTask) => void;
    vi.spyOn(agentService, "executeTask").mockImplementation(
      () =>
        new Promise<AgentTask>((resolve) => {
          resolveExecute = resolve;
        }),
    );

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("暂无任务")).toBeInTheDocument(),
    );
    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "任务A" } });
    fireEvent.click(screen.getByRole("button", { name: "执行" }));
    fireEvent.change(input, { target: { value: "任务B" } });

    resolveExecute(makeTask());
    await waitFor(() =>
      expect(useAgentListStore.getState().tasks).toHaveLength(1),
    );
    expect(input.value).toBe("任务B");
  });

  it("输入未被改写时执行成功仍清空", async () => {
    vi.spyOn(agentService, "listTasks").mockResolvedValue([]);
    vi.spyOn(agentService, "executeTask").mockResolvedValue(makeTask());
    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("暂无任务")).toBeInTheDocument(),
    );
    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "任务A" } });
    fireEvent.click(screen.getByRole("button", { name: "执行" }));
    await waitFor(() => expect(input.value).toBe(""));
  });
});

describe("AgentPage 提交失败保留输入（issue #234）", () => {
  it("执行失败时输入框不被清空并展示错误", async () => {
    vi.spyOn(agentService, "listTasks").mockResolvedValue([]);
    vi.spyOn(agentService, "executeTask").mockRejectedValue(
      new Error("execute failed"),
    );

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("暂无任务")).toBeInTheDocument(),
    );
    const input = screen.getByPlaceholderText(
      "输入任务名称...",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "保留任务名" } });
    fireEvent.click(screen.getByText("执行"));

    await waitFor(() =>
      expect(agentService.executeTask).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(screen.getByText(/execute failed/)).toBeInTheDocument(),
    );
    expect(input.value).toBe("保留任务名");
  });
});
