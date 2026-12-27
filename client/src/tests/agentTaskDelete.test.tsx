/**
 * Agent 任务页终态任务删除入口（issue #481）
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
    id: "task-delete-1",
    name: "待删任务",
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

describe("AgentPage 终态任务删除（issue #481）", () => {
  it("终态任务带确认删除并从列表移除", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    const deleteSpy = vi
      .spyOn(agentService, "deleteTask")
      .mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("待删任务")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(task.id));
    await waitFor(() => expect(screen.queryByText("待删任务")).toBeNull());
  });

  it("取消确认时不调用删除接口", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    const deleteSpy = vi
      .spyOn(agentService, "deleteTask")
      .mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(false);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("待删任务")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("活跃态任务不显示删除按钮", async () => {
    const task = makeTask({ id: "task-running", status: "blocked" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("待删任务")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
  });
});
