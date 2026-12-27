/**
 * Agent 任务删除 store 状态一致性（issue #520）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTask } from "../types";
import { agentService } from "../services/agentService";
import { useAgentListStore } from "../stores/agent/agent-list.slice";
import { useAgentDetailStore } from "../stores/agent/agent-config.slice";
import { getAgentStoreState } from "../stores/agent";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-del-1",
    name: "待删任务",
    status: "completed",
    created_at: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  useAgentListStore.setState({
    tasks: [],
    error: null,
    taskProgress: null,
    isLoading: false,
  });
  useAgentDetailStore.setState({ selectedTask: null, taskLogs: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Agent 任务删除 store 状态一致性（issue #520）", () => {
  it("同一任务删除在途时忽略重复调用，完成后可再次调用", async () => {
    let resolveFirst!: () => void;
    const deleteSpy = vi
      .spyOn(agentService, "deleteTask")
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const task = makeTask();
    useAgentListStore.setState({ tasks: [task], error: null });

    const first = useAgentListStore.getState().deleteTask(task.id);
    const second = useAgentListStore.getState().deleteTask(task.id);
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    resolveFirst();
    await Promise.all([first, second]);
    expect(useAgentListStore.getState().tasks).toEqual([]);

    await useAgentListStore.getState().deleteTask(task.id);
    expect(deleteSpy).toHaveBeenCalledTimes(2);
  });

  it("删除失败时保留 selectedTask 与列表任务", async () => {
    vi.spyOn(agentService, "deleteTask").mockRejectedValue(
      new Error("delete failed"),
    );
    const task = makeTask();
    useAgentListStore.setState({ tasks: [task], error: null });
    useAgentDetailStore.setState({ selectedTask: task, taskLogs: ["log"] });

    await getAgentStoreState().deleteTask(task.id);

    expect(useAgentListStore.getState().tasks).toHaveLength(1);
    expect(useAgentDetailStore.getState().selectedTask?.id).toBe(task.id);
    expect(useAgentListStore.getState().error).toContain("delete failed");
  });

  it("删除成功清空该任务的 taskProgress 快照", async () => {
    vi.spyOn(agentService, "deleteTask").mockResolvedValue(undefined);
    const task = makeTask();
    useAgentListStore.setState({
      tasks: [task],
      taskProgress: {
        agentId: task.id,
        state: "completed",
        progress: 100,
        message: "done",
      },
    });

    await useAgentListStore.getState().deleteTask(task.id);

    expect(useAgentListStore.getState().taskProgress).toBeNull();
  });
});
