import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AgentRuntimePanel } from "../components/views/agent-runtime/AgentRuntimePanel";

// 与既有 client 组件测试同一套 mock（`http` / `httpLegacy` 都指向同一 stub）
const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock("../services/httpClient", () => ({
  http: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
  httpLegacy: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

/** 一条运行台账行（字段与 `/v1/agents/runs` 响应一致） */
function run(overrides: Record<string, unknown> = {}) {
  return {
    toolCallId: "run-1",
    agentId: "run-1",
    name: "写周报",
    agentType: "architect",
    status: "failed",
    descriptorSource: "role-store",
    batchId: null,
    taskKey: null,
    startedAt: 1700000000000,
    endedAt: 1700000001000,
    error: "子代理执行未完成",
    attribution: null,
    ...overrides,
  };
}

function mockEndpoints(runs: unknown[]): void {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve(
      url.startsWith("/v1/agents/control")
        ? { spawn: { paused: false }, agents: [] }
        : { total: runs.length, runs },
    ),
  );
}

describe("AgentRuntimePanel —— 失败归因渲染（接线期③ ③-A）", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("失败 run 带归因 ⇒ 渲染起点与候选（按 score 降序，两位小数）", async () => {
    mockEndpoints([
      run({
        attribution: {
          failedNodeId: "step:tu_2",
          candidates: [
            {
              nodeId: "step:tu_1",
              kind: "task",
              distance: 1,
              score: 1,
              pathEvidenceRefs: ["tool_use:tu_1"],
            },
            {
              nodeId: "architect",
              kind: "agent",
              distance: 3,
              score: 0.2,
              pathEvidenceRefs: [],
            },
          ],
        },
      }),
    ]);

    render(<AgentRuntimePanel isDark={false} />);

    await waitFor(() => {
      expect(
        screen.getByText(
          "归因（起点 step:tu_2）：step:tu_1(1.00) → architect(0.20)",
        ),
      ).toBeTruthy();
    });
  });

  it("完成态（无归因）⇒ 不渲染归因行", async () => {
    mockEndpoints([run({ status: "completed" })]);

    render(<AgentRuntimePanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByText("写周报")).toBeTruthy();
    });
    expect(screen.queryByText(/归因（起点/)).toBeNull();
  });

  it("有归因但候选为空 ⇒ 明示「无上游候选」（不编造结论）", async () => {
    mockEndpoints([
      run({ attribution: { failedNodeId: "run:run-1", candidates: [] } }),
    ]);

    render(<AgentRuntimePanel isDark={false} />);

    await waitFor(() => {
      expect(
        screen.getByText("归因（起点 run:run-1）：无上游候选"),
      ).toBeTruthy();
    });
  });

  it("多行 run：仅带归因的那行出现归因行", async () => {
    mockEndpoints([
      run({ toolCallId: "run-ok", name: "已完成的活", status: "completed" }),
      run({
        toolCallId: "run-bad",
        name: "失败的活",
        attribution: {
          failedNodeId: "run:run-bad",
          candidates: [
            {
              nodeId: "architect",
              kind: "agent",
              distance: 1,
              score: 0.2,
              pathEvidenceRefs: ["agent_run:run-bad"],
            },
          ],
        },
      }),
    ]);

    render(<AgentRuntimePanel isDark={false} />);

    await waitFor(() => {
      expect(
        screen.getByText("归因（起点 run:run-bad）：architect(0.20)"),
      ).toBeTruthy();
    });
    expect(screen.getAllByText(/归因（起点/)).toHaveLength(1);
  });
});

describe("AgentRuntimePanel —— 加载容错与活跃角色展示（issue #311）", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("runs 失败时保留 control 活跃代理并显示错误，DB 角色显示 roleAgentId", async () => {
    mockGet.mockImplementation((url: string) => {
      if (url.startsWith("/v1/agents/control")) {
        return Promise.resolve({
          spawn: { paused: false },
          agents: [
            {
              id: "x-role-run-311",
              name: "架构师任务",
              type: "custom",
              roleAgentId: "architect",
              status: "running",
              startTime: 1700000000000,
            },
          ],
        });
      }
      return Promise.reject(new Error("runs failed"));
    });

    render(<AgentRuntimePanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByText(/architect/)).toBeTruthy();
    });
    expect(screen.queryByText(/custom/)).toBeNull();
    expect(screen.getByText(/加载失败/)).toBeTruthy();
  });

  it("自动轮询不进入 loading，刷新按钮保持可用", async () => {
    const intervals: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval.bind(globalThis);
    const intervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((
        cb: TimerHandler,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (typeof cb === "function" && (ms === 5000 || ms === 15000)) {
          intervals.push(cb as () => void);
          return 999 as unknown as ReturnType<typeof setInterval>;
        }
        return realSetInterval(cb, ms, ...args);
      }) as typeof setInterval);

    try {
      mockEndpoints([]);
      render(<AgentRuntimePanel isDark={false} />);

      await waitFor(() =>
        expect(screen.getByText("暂无运行记录。")).toBeTruthy(),
      );
      const button = screen.getByRole("button", { name: "刷新" });
      expect(button).not.toBeDisabled();

      mockGet.mockImplementation(
        () => new Promise(() => {}) as Promise<unknown>,
      );
      const poll = intervals[intervals.length - 1];
      expect(poll).toBeTruthy();
      act(() => {
        poll?.();
      });
      await Promise.resolve();

      expect(screen.getByRole("button", { name: "刷新" })).not.toBeDisabled();
      expect(screen.queryByText("刷新中...")).toBeNull();
    } finally {
      intervalSpy.mockRestore();
    }
  });
});

describe("AgentRuntimePanel —— spawn 暂停控制（issue #616）", () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPost.mockReset();
    mockEndpoints([]);
  });

  it("暂停与恢复 spawn 调用对应接口并同步状态", async () => {
    mockPost.mockImplementation((url: string) =>
      url === "/v1/agents/pause"
        ? Promise.resolve({ spawn: { paused: true, reason: "手动暂停" } })
        : Promise.resolve({ spawn: { paused: false } }),
    );
    render(<AgentRuntimePanel isDark={false} />);

    const pauseButton = await screen.findByRole("button", {
      name: "暂停新委派",
    });
    fireEvent.click(pauseButton);

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/v1/agents/pause", {
        reason: "手动暂停",
      }),
    );
    expect(await screen.findByText(/已暂停新委派/)).toBeTruthy();
    const resumeButton = await screen.findByRole("button", { name: "恢复委派" });
    fireEvent.click(resumeButton);

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/v1/agents/resume"),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "暂停新委派" })).toBeTruthy(),
    );
  });

  it("暂停请求失败显示错误且状态保持未暂停", async () => {
    mockPost.mockRejectedValue(new Error("pause failed"));
    render(<AgentRuntimePanel isDark={false} />);

    const pauseButton = await screen.findByRole("button", {
      name: "暂停新委派",
    });
    fireEvent.click(pauseButton);

    expect(await screen.findByText(/操作失败/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "暂停新委派" })).toBeTruthy();
  });

  it("操作失败提示可被成功刷新清除（issue #716）", async () => {
    mockPost.mockRejectedValue(new Error("pause failed"));
    render(<AgentRuntimePanel isDark={false} />);

    const pauseButton = await screen.findByRole("button", {
      name: "暂停新委派",
    });
    fireEvent.click(pauseButton);
    expect(await screen.findByText(/操作失败/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() =>
      expect(screen.queryByText(/操作失败/)).toBeNull(),
    );
  });

  it("暂停进行中刷新按钮禁用，完成后恢复（issue #985）", async () => {
    let resolvePause!: (value: unknown) => void;
    mockPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePause = resolve;
        }),
    );
    render(<AgentRuntimePanel isDark={false} />);

    const pauseButton = await screen.findByRole("button", {
      name: "暂停新委派",
    });
    fireEvent.click(pauseButton);
    const refresh = screen.getByRole("button", { name: "刷新" });
    expect(refresh).toBeDisabled();

    resolvePause({ spawn: { paused: true, reason: "手动暂停" } });
    expect(
      await screen.findByRole("button", { name: "恢复委派" }),
    ).toBeTruthy();
    await waitFor(() => expect(refresh).not.toBeDisabled());
  });

  it("暂停按钮同一 tick 双击只发一次请求（issue #652）", async () => {
    let resolvePause!: (value: unknown) => void;
    mockPost.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePause = resolve;
        }),
    );
    render(<AgentRuntimePanel isDark={false} />);

    const pauseButton = await screen.findByRole("button", {
      name: "暂停新委派",
    });
    act(() => {
      pauseButton.click();
      pauseButton.click();
    });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(pauseButton).toBeDisabled();

    resolvePause({ spawn: { paused: true, reason: "手动暂停" } });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "恢复委派" })).toBeTruthy(),
    );

    mockPost.mockResolvedValueOnce({ spawn: { paused: false } });
    fireEvent.click(screen.getByRole("button", { name: "恢复委派" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledTimes(2),
    );
  });
});
