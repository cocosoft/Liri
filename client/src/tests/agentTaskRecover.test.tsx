/**
 * Agent 任务 LOST 恢复入口（issue #569）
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
import AgentPage from "../components/views/AgentPage";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-lost-1",
    name: "失联任务",
    status: "lost",
    created_at: Date.now(),
    error: "lost error",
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

describe("AgentPage LOST 任务恢复（issue #569）", () => {
  it("lost 任务显示恢复按钮，双击只调用一次并更新为 pending", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    let resolveRecover!: (value: { success: boolean; taskId: string }) => void;
    const recoverSpy = vi.spyOn(agentService, "recoverTask").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRecover = resolve;
        }),
    );
    useAgentListStore.setState({ tasks: [task], error: null });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("失联任务")).toBeTruthy());
    const recoverButton = screen.getByRole("button", { name: "恢复" });
    fireEvent.click(recoverButton);
    fireEvent.click(recoverButton);
    expect(recoverSpy).toHaveBeenCalledTimes(1);

    resolveRecover({ success: true, taskId: task.id });
    await waitFor(() =>
      expect(useAgentListStore.getState().tasks[0]?.status).toBe("pending"),
    );
    expect(useAgentListStore.getState().tasks[0]?.error).toBeUndefined();
  });

  it("非 lost 任务不显示恢复按钮", async () => {
    const task = makeTask({ id: "task-running", status: "running" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("失联任务")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "恢复" })).toBeNull();
  });
});
