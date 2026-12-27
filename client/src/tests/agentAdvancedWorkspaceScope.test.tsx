/**
 * Agent 高级管理（`/agent/advanced`）接线测试
 *
 * 2026-12-03（Agent 治理 P1）：不再依赖工作空间 swarm 接口，改为：
 * - `/v1/agents/catalog`（内置 + DB 角色）
 * - `/v1/agents/control`（活跃投影）
 * - `/v1/soul`（身份配置）
 * - 策略选择写入 `agent.defaultStrategy`
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
}));

vi.mock("../stores/configStore", () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({ config: { theme: "light" } }),
}));

vi.mock("../services/httpClient", () => ({
  httpLegacy: { get: h.get, put: h.put },
}));

// 子组件替身：保留必要交互，隔离渲染依赖
vi.mock("../components/Agent/AgentStrategySelector", () => ({
  default: ({
    strategies,
    currentStrategy,
    onSelect,
  }: {
    strategies: Array<{ id: string; name: string }>;
    currentStrategy?: string;
    onSelect: (id: string) => void;
  }) => (
    <div>
      <span data-testid="current-strategy">{currentStrategy}</span>
      {strategies.map((s) => (
        <button key={s.id} onClick={() => onSelect(s.id)}>
          {s.name}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../components/Agent/AgentSwarmView", () => ({
  default: ({
    agents,
  }: {
    agents: Array<{ id: string; name: string; status?: string }>;
  }) => (
    <div>
      {agents.map((a) => (
        <span key={a.id} data-testid={`swarm-${a.id}`} data-status={a.status}>
          {a.name}
        </span>
      ))}
    </div>
  ),
}));
vi.mock("../components/Agent/AgentIdentityConfig", () => ({
  default: ({
    content,
    onChange,
    onSave,
    saving,
    message,
  }: {
    content: string;
    onChange: (value: string) => void;
    onSave: () => void;
    saving: boolean;
    message: { type: "success" | "error"; text: string } | null;
  }) => (
    <div>
      <textarea
        data-testid="soul-editor"
        value={content}
        onChange={(e) => onChange(e.target.value)}
      />
      <button onClick={onSave} disabled={saving}>
        保存身份
      </button>
      {message && <span data-testid="soul-message">{message.text}</span>}
    </div>
  ),
}));
vi.mock("../components/Workspace/AgentModelBindingConfig", () => ({
  default: () => null,
}));
vi.mock("../components/views/agent-runtime/AgentRuntimePanel", () => ({
  AgentRuntimePanel: () => null,
}));

import AgentAdvancedPage from "../components/views/AgentAdvancedPage";

describe("Agent 高级管理：真实数据源接线", () => {
  beforeEach(() => {
    h.get.mockReset();
    h.put.mockReset();
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });
    h.put.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("加载目录 / 活跃投影 / SOUL，并在 Swarm 页展示目录条目", async () => {
    render(<AgentAdvancedPage />);

    await waitFor(() => {
      expect(h.get).toHaveBeenCalledWith("/v1/agents/catalog");
      expect(h.get).toHaveBeenCalledWith("/v1/agents/control");
      expect(h.get).toHaveBeenCalledWith("/v1/soul");
    });

    fireEvent.click(screen.getByText("Swarm编排"));
    await waitFor(() => expect(screen.getByText("General")).toBeTruthy());
  });

  it("选择策略时写入 agent.defaultStrategy", async () => {
    render(<AgentAdvancedPage />);

    const strategy = await screen.findByText("General");
    fireEvent.click(strategy);

    await waitFor(() => {
      expect(h.put).toHaveBeenCalledWith("/v1/config/agent.defaultStrategy", {
        value: "general",
      });
    });
  });

  it("默认策略指向禁用角色时过滤该角色并回退到首个有效策略", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
            {
              agentId: "disabled-role",
              name: "禁用角色",
              description: "被禁用的数据库角色",
              source: "db",
              kind: "selectable",
              enabled: false,
              model: null,
              canDelegate: false,
              supportBackground: false,
            },
          ],
          defaultStrategy: "disabled-role",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);

    await waitFor(() => {
      expect(screen.getByTestId("current-strategy").textContent).toBe(
        "general",
      );
    });
    expect(screen.getByText("General")).toBeTruthy();
    expect(screen.queryByText("禁用角色")).toBeNull();
  });

  it("策略保存失败时保持原选中策略并展示错误", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
            {
              agentId: "explore",
              name: "Explore",
              description: "Explore agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });
    h.put.mockRejectedValueOnce(new Error("save failed"));

    render(<AgentAdvancedPage />);

    await waitFor(() => {
      expect(screen.getByTestId("current-strategy").textContent).toBe(
        "general",
      );
    });
    fireEvent.click(screen.getByText("Explore"));

    expect(await screen.findByText("save failed")).toBeTruthy();
    expect(screen.getByTestId("current-strategy").textContent).toBe("general");
  });

  it("策略保存进行中忽略重复点击（issue #480）", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
            {
              agentId: "explore",
              name: "Explore",
              description: "Explore agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });
    let resolvePut!: () => void;
    h.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );

    render(<AgentAdvancedPage />);
    await waitFor(() =>
      expect(screen.getByTestId("current-strategy").textContent).toBe(
        "general",
      ),
    );

    fireEvent.click(screen.getByText("Explore"));
    fireEvent.click(screen.getByText("General"));
    expect(h.put).toHaveBeenCalledTimes(1);

    resolvePut();
    await waitFor(() =>
      expect(screen.getByTestId("current-strategy").textContent).toBe(
        "explore",
      ),
    );
    expect(h.put).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("General"));
    await waitFor(() =>
      expect(screen.getByTestId("current-strategy").textContent).toBe(
        "general",
      ),
    );
    expect(h.put).toHaveBeenCalledTimes(2);
  });

  it("SOUL 保存同一 tick 双击只发一次 PUT（issue #771）", async () => {
    render(<AgentAdvancedPage />);
    fireEvent.click(await screen.findByText("身份配置"));
    await screen.findByTestId("soul-editor");
    let resolvePut!: () => void;
    h.put
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePut = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const saveBtn = screen.getByRole("button", { name: "保存身份" });
    act(() => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.put).toHaveBeenCalledWith("/v1/soul", { content: "# SOUL" });
    expect(saveBtn).toBeDisabled();

    resolvePut();
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(2));
  });

  it("SOUL 保存成功后继续编辑清除旧成功提示（issue #1163）", async () => {
    render(<AgentAdvancedPage />);
    fireEvent.click(await screen.findByText("身份配置"));
    await screen.findByTestId("soul-editor");

    fireEvent.click(screen.getByRole("button", { name: "保存身份" }));
    await waitFor(() =>
      expect(screen.getByTestId("soul-message").textContent).not.toBe(""),
    );

    fireEvent.change(screen.getByTestId("soul-editor"), {
      target: { value: "# SOUL edited" },
    });
    expect(screen.queryByTestId("soul-message")).toBeNull();
  });

  it("Swarm 视图按 roleAgentId 识别 DB 自定义角色运行态", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
            {
              agentId: "architect",
              name: "架构师",
              description: "DB 自定义角色",
              source: "db",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: false,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({
          agents: [
            {
              id: "x-role-run-272",
              type: "custom",
              status: "running",
              roleAgentId: "architect",
            },
          ],
        });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);
    fireEvent.click(await screen.findByText("Swarm编排"));

    await waitFor(() => {
      expect(
        screen.getByTestId("swarm-architect").getAttribute("data-status"),
      ).toBe("running");
    });
  });

  it("控制面加载失败显示错误提示（issue #782）", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.reject(new Error("control failed"));
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);

    expect(await screen.findByText(/control failed/)).toBeTruthy();
    expect(screen.getByText("General")).toBeTruthy();
  });

  it("Swarm 编排视图不展示禁用角色（issue #783）", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
            {
              agentId: "disabled-role",
              name: "禁用角色",
              description: "被禁用的数据库角色",
              source: "db",
              kind: "selectable",
              enabled: false,
              model: null,
              canDelegate: false,
              supportBackground: false,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);
    fireEvent.click(await screen.findByText("Swarm编排"));

    await waitFor(() =>
      expect(screen.getByTestId("swarm-general")).toBeTruthy(),
    );
    expect(screen.queryByTestId("swarm-disabled-role")).toBeNull();
  });

  it("SOUL 加载失败不影响策略管理", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.resolve({
          entries: [
            {
              agentId: "general",
              name: "General",
              description: "General purpose agent",
              source: "builtin",
              kind: "selectable",
              enabled: true,
              model: null,
              canDelegate: false,
              supportBackground: true,
            },
          ],
          defaultStrategy: "general",
        });
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.reject(new Error("soul read failed"));
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);

    await waitFor(() => expect(screen.getByText("General")).toBeTruthy());
    expect(screen.queryByText("soul read failed")).toBeNull();
  });

  it("目录加载失败显示错误但身份配置仍可用", async () => {
    h.get.mockImplementation((path: string) => {
      if (path === "/v1/agents/catalog") {
        return Promise.reject(new Error("catalog failed"));
      }
      if (path === "/v1/agents/control") {
        return Promise.resolve({ agents: [] });
      }
      if (path === "/v1/soul") {
        return Promise.resolve({ data: { content: "# SOUL" } });
      }
      return Promise.reject(new Error(`unexpected path: ${path}`));
    });

    render(<AgentAdvancedPage />);

    expect(await screen.findByText("catalog failed")).toBeTruthy();
    fireEvent.click(screen.getByText("身份配置"));
    await waitFor(() =>
      expect(screen.getByTestId("soul-editor")).toBeTruthy(),
    );
  });
});
