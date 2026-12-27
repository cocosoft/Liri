/**
 * Agent 角色启禁用切换防重与本地更新（issue #568）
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

const h = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
}));

vi.mock("../services/httpClient", () => ({
  httpLegacy: { get: h.get, put: h.put, post: vi.fn(), delete: h.delete },
  http: { get: h.get, put: h.put, post: vi.fn(), delete: h.delete },
}));
vi.mock("../services/modelService", () => ({
  modelService: { list: h.list },
}));
vi.mock("../stores/configStore", () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({ config: { theme: "light" } }),
}));
vi.mock("../components/views/agent-runtime/AgentRuntimePanel", () => ({
  AgentRuntimePanel: () => null,
}));

import CouncilAgentRolesPage from "../components/views/CouncilAgentRolesPage";

const disabledRole = {
  id: "1",
  agentId: "architect",
  name: "架构师",
  expertise: ["架构"],
  weight: 1,
  systemPrompt: "",
  icon: "🏗️",
  sortOrder: 0,
  enabled: false,
};

beforeEach(() => {
  h.get.mockReset();
  h.put.mockReset();
  h.delete.mockReset();
  h.list.mockReset();
  h.delete.mockResolvedValue(undefined);
  h.get.mockImplementation((url: string) => {
    if (url === "/v1/agent-roles") return Promise.resolve([disabledRole]);
    if (url === "/v1/agents/usage") return Promise.resolve({ entries: [] });
    return Promise.resolve({});
  });
  h.list.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CouncilAgentRolesPage 启禁用切换（issue #568）", () => {
  it("双击只发一次 PUT，成功后本地更新且不整页 loading", async () => {
    let resolvePut!: () => void;
    h.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("button", { name: "启用" });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(toggle).toBeDisabled();
    expect(screen.queryByText("加载中...")).toBeNull();

    resolvePut();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "禁用" })).toBeTruthy(),
    );
    expect(h.put).toHaveBeenCalledTimes(1);
  });

  it("启禁用重试成功后清除旧错误横幅（issue #1138）", async () => {
    h.put
      .mockRejectedValueOnce(new Error("toggle failed"))
      .mockResolvedValueOnce(undefined);
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "启用" }));
    expect(await screen.findByText("toggle failed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "启用" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "禁用" })).toBeTruthy(),
    );
    expect(screen.queryByText("toggle failed")).toBeNull();
  });

  it("切换失败保持原状态并展示错误", async () => {
    h.put.mockRejectedValue(new Error("toggle failed"));
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("button", { name: "启用" });
    fireEvent.click(toggle);

    expect(await screen.findByText("toggle failed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "启用" })).toBeTruthy();
  });

  it("同一 tick 双击确认删除只调用一次 DELETE（issue #743）", async () => {
    let currentRoles = [disabledRole];
    h.get.mockImplementation((url: string) => {
      if (url === "/v1/agent-roles") return Promise.resolve(currentRoles);
      if (url === "/v1/agents/usage") return Promise.resolve({ entries: [] });
      return Promise.resolve({});
    });
    let resolveDelete!: () => void;
    h.delete.mockImplementationOnce(async () => {
      currentRoles = [];
      await new Promise<void>((resolve) => {
        resolveDelete = resolve;
      });
    });
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const confirm = await screen.findByRole("button", { name: "确认删除" });
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(h.delete).toHaveBeenCalledTimes(1);
    expect(confirm).toBeDisabled();

    resolveDelete();
    await waitFor(() => expect(screen.queryByText("架构师")).toBeNull());
    expect(screen.queryByText(/删除失败/)).toBeNull();
  });

  it("删除成功后列表重载失败也不显示已删除角色（issue #816）", async () => {
    let roleGets = 0;
    h.get.mockImplementation((url: string) => {
      if (url === "/v1/agent-roles") {
        roleGets += 1;
        return roleGets === 1
          ? Promise.resolve([disabledRole])
          : Promise.reject(new Error("reload failed"));
      }
      if (url === "/v1/agents/usage") return Promise.resolve({ entries: [] });
      return Promise.resolve({});
    });
    h.delete.mockResolvedValue(undefined);
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(screen.queryByText("架构师")).toBeNull());
    expect(await screen.findByText(/reload failed/)).toBeTruthy();
  });

  it("保存进行中禁用角色表单输入（issue #1225）", async () => {
    let resolvePut!: () => void;
    h.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const nameInput = screen.getByDisplayValue("架构师");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(nameInput).toBeDisabled();

    resolvePut();
    await waitFor(() =>
      expect(screen.queryByDisplayValue("架构师")).toBeNull(),
    );
  });

  it("保存进行中取消按钮禁用且不关闭弹窗（issue #927）", async () => {
    let resolvePut!: () => void;
    h.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const cancel = screen.getByRole("button", { name: "取消" });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(cancel).toBeDisabled();
    expect(screen.getByDisplayValue("架构师")).toBeTruthy();

    resolvePut();
    await waitFor(() =>
      expect(screen.queryByDisplayValue("架构师")).toBeNull(),
    );
  });

  it("角色保存成功后列表重载失败仍显示已保存内容（issue #864）", async () => {
    let roleGets = 0;
    h.get.mockImplementation((url: string) => {
      if (url === "/v1/agent-roles") {
        roleGets += 1;
        return roleGets === 1
          ? Promise.resolve([disabledRole])
          : Promise.reject(new Error("reload failed"));
      }
      if (url === "/v1/agents/usage") return Promise.resolve({ entries: [] });
      return Promise.resolve({});
    });
    h.put.mockResolvedValue(undefined);
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const nameInput = screen.getByDisplayValue("架构师");
    fireEvent.change(nameInput, { target: { value: "架构师2" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(screen.getByText("架构师2")).toBeTruthy());
    expect(await screen.findByText(/reload failed/)).toBeTruthy();
  });

  it("编辑已绑定不可用模型时保持显示并标注不可用（issue #715）", async () => {
    h.get.mockImplementation((url: string) => {
      if (url === "/v1/agent-roles") {
        return Promise.resolve([{ ...disabledRole, model: "old-model" }]);
      }
      if (url === "/v1/agents/usage") return Promise.resolve({ entries: [] });
      return Promise.resolve({});
    });
    h.list.mockResolvedValue([]);
    render(
      <MemoryRouter>
        <CouncilAgentRolesPage />
      </MemoryRouter>,
    );

    await screen.findByText("架构师");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("old-model");
    expect(screen.getByText("old-model（不可用）")).toBeTruthy();
  });
});
