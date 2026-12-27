/**
 * Agent 任务页 blocked 状态取消入口（issue #339）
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
    id: "task-blocked-1",
    name: "阻塞任务",
    status: "blocked",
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

describe("AgentPage blocked 任务取消按钮（issue #339）", () => {
  it("blocked 任务显示取消按钮并调用取消接口", async () => {
    const task = makeTask();
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    const cancelSpy = vi
      .spyOn(agentService, "cancelTask")
      .mockResolvedValue(undefined);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    const cancelButton = await screen.findByRole("button", { name: "取消" });
    fireEvent.click(cancelButton);

    await waitFor(() => expect(cancelSpy).toHaveBeenCalledWith(task.id));
  });

  it("终态任务不显示取消按钮", async () => {
    const task = makeTask({ status: "completed" });
    vi.spyOn(agentService, "listTasks").mockResolvedValue([task]);
    useAgentListStore.setState({ tasks: [task] });

    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("阻塞任务")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
  });
});
