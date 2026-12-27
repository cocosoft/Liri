/**
 * Agent 模型绑定保存失败回滚（issue #233）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  list: vi.fn(),
}));

vi.mock("../services/httpClient", () => ({
  httpLegacy: { get: h.get, put: h.put },
}));
vi.mock("../services/modelService", () => ({
  modelService: { list: h.list },
}));

import AgentModelBindingConfig from "../components/Workspace/AgentModelBindingConfig";

beforeEach(() => {
  h.get.mockReset();
  h.put.mockReset();
  h.list.mockReset();
  h.get.mockResolvedValue([
    { agentId: "architect", name: "架构师", model: "model-a" },
  ]);
  h.list.mockResolvedValue([
    {
      id: "1",
      modelId: "model-a",
      name: "Model A",
      type: "chat",
      enabled: true,
    },
    {
      id: "2",
      modelId: "model-b",
      name: "Model B",
      type: "chat",
      enabled: true,
    },
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentModelBindingConfig 保存失败回滚（issue #233）", () => {
  it("PUT 失败时下拉回退到最后保存的模型", async () => {
    h.put.mockRejectedValue(new Error("save failed"));
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    expect(select.value).toBe("model-a");

    fireEvent.change(select, { target: { value: "model-b" } });
    expect(select.value).toBe("model-b");

    fireEvent.click(screen.getByRole("button"));
    expect(h.put).toHaveBeenCalledWith("/v1/agent-roles/architect", {
      model: "model-b",
    });
    expect(await screen.findByText("save failed")).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
        "model-a",
      );
    });
  });

  it("PUT 成功时保持新模型", async () => {
    h.put.mockResolvedValue(undefined);
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "model-b" } });
    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => expect(h.put).toHaveBeenCalled());
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
      "model-b",
    );
  });

  it("模型列表失败时仍展示角色并显示错误（issue #442）", async () => {
    h.list.mockRejectedValue(new Error("models failed"));
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    expect(screen.getByText("架构师")).toBeTruthy();
    expect(select).toBeTruthy();
    expect(await screen.findByText("models failed")).toBeTruthy();
  });
});
