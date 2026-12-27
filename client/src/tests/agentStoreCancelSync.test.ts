/**
 * Agent 跨 Store 取消状态同步（issue #180）
 *
 * list slice 取消成功会写 killed；统一入口 cancelTask 必须同步 selectedTask 为同一状态，
 * 取消失败时不得把 selectedTask 强写成 failed。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "../types";
import { agentService } from "../services/agentService";
import { useAgentListStore } from "../stores/agent/agent-list.slice";
import { useAgentDetailStore } from "../stores/agent/agent-config.slice";
import { getAgentStoreState } from "../stores/agent";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    name: "测试任务",
    status: "running",
    created_at: Date.now(),
    ...overrides,
  };
}

describe("Agent Store cancelTask 跨 Store 同步（issue #180）", () => {
  beforeEach(() => {
    useAgentListStore.setState({ tasks: [], error: null });
    useAgentDetailStore.setState({ selectedTask: null, taskLogs: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("取消成功：list 与 selectedTask 均为 killed", async () => {
    vi.spyOn(agentService, "cancelTask").mockResolvedValue(undefined);
    const task = makeTask();
    useAgentListStore.setState({ tasks: [task] });
    useAgentDetailStore.setState({ selectedTask: task });

    await getAgentStoreState().cancelTask(task.id);

    expect(useAgentListStore.getState().tasks[0]?.status).toBe("killed");
    expect(useAgentDetailStore.getState().selectedTask?.status).toBe("killed");
  });

  it("取消失败：list 与 selectedTask 保持 running 且记录 error", async () => {
    vi.spyOn(agentService, "cancelTask").mockRejectedValue(
      new Error("cancel failed"),
    );
    const task = makeTask();
    useAgentListStore.setState({ tasks: [task], error: null });
    useAgentDetailStore.setState({ selectedTask: task });

    await getAgentStoreState().cancelTask(task.id);

    expect(useAgentListStore.getState().tasks[0]?.status).toBe("running");
    expect(useAgentDetailStore.getState().selectedTask?.status).toBe("running");
    expect(useAgentListStore.getState().error).toContain("cancel failed");
  });
});

describe("Agent Store cancelTask 在途防重（issue #395）", () => {
  beforeEach(() => {
    useAgentListStore.setState({ tasks: [], error: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("同一任务取消在途时忽略重复调用，完成后可再次调用", async () => {
    let resolveFirst!: () => void;
    const cancelSpy = vi
      .spyOn(agentService, "cancelTask")
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const task = makeTask();
    useAgentListStore.setState({ tasks: [task], error: null });

    const first = useAgentListStore.getState().cancelTask(task.id);
    const second = useAgentListStore.getState().cancelTask(task.id);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    resolveFirst();
    await Promise.all([first, second]);
    expect(useAgentListStore.getState().tasks[0]?.status).toBe("killed");

    await useAgentListStore.getState().cancelTask(task.id);
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });
});

describe("Agent Store 取消后清空进度快照（issue #441）", () => {
  beforeEach(() => {
    useAgentListStore.setState({
      tasks: [],
      error: null,
      taskProgress: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("取消成功清除该任务的 taskProgress 旧 running 快照", async () => {
    vi.spyOn(agentService, "cancelTask").mockResolvedValue(undefined);
    const task = makeTask();
    useAgentListStore.setState({
      tasks: [task],
      taskProgress: {
        agentId: task.id,
        state: "running",
        progress: 50,
        message: "running",
      },
    });

    await useAgentListStore.getState().cancelTask(task.id);

    expect(useAgentListStore.getState().taskProgress).toBeNull();
  });
});
