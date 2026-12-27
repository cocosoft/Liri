/**
 * Agent 模型绑定保存失败回滚（issue #233）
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

  it("模型列表不含已绑定模型时保持显示并标注不可用（issue #676）", async () => {
    h.list.mockResolvedValue([
      {
        id: "2",
        modelId: "model-b",
        name: "Model B",
        type: "chat",
        enabled: true,
      },
    ]);
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    expect(select.value).toBe("model-a");
    expect(screen.getByText("model-a（不可用）")).toBeTruthy();
  });

  it("保存成功后继续修改模型清除旧成功提示（issue #1163）", async () => {
    h.put.mockResolvedValue(undefined);
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(document.querySelector(".bg-green-50")).toBeTruthy(),
    );

    fireEvent.change(select, { target: { value: "model-b" } });
    expect(document.querySelector(".bg-green-50")).toBeNull();
  });

  it("保存进行中禁用该角色模型下拉（issue #880）", async () => {
    let resolvePut!: () => void;
    h.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePut = resolve;
        }),
    );
    render(<AgentModelBindingConfig isDark={false} />);

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    const button = screen.getByRole("button");
    fireEvent.click(button);
    expect(select).toBeDisabled();

    resolvePut();
    await waitFor(() => expect(select).not.toBeDisabled());
  });

  it("同一 tick 双击同一角色保存只发一次 PUT（issue #770）", async () => {
    let resolvePut!: () => void;
    h.put
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePut = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    render(<AgentModelBindingConfig isDark={false} />);

    const button = await screen.findByRole("button");
    act(() => {
      button.click();
      button.click();
    });
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();

    resolvePut();
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(2));
  });

  it("多角色并发保存按钮状态互不干扰（issue #521）", async () => {
    h.get.mockResolvedValue([
      { agentId: "architect", name: "架构师", model: "model-a" },
      { agentId: "explore", name: "探索者", model: "model-a" },
    ]);
    let resolveA!: () => void;
    let resolveB!: () => void;
    h.put.mockImplementation((url: string) =>
      url.includes("architect")
        ? new Promise<void>((resolve) => {
            resolveA = resolve;
          })
        : new Promise<void>((resolve) => {
            resolveB = resolve;
          }),
    );
    render(<AgentModelBindingConfig isDark={false} />);

    await screen.findByText("探索者");
    const [buttonA, buttonB] = screen.getAllByRole("button");
    fireEvent.click(buttonA);
    await waitFor(() => expect(buttonA).toBeDisabled());
    fireEvent.click(buttonB);
    await waitFor(() => expect(buttonB).toBeDisabled());
    expect(buttonA).toBeDisabled();

    resolveA();
    await waitFor(() => expect(buttonA).not.toBeDisabled());
    expect(buttonB).toBeDisabled();

    resolveB();
    await waitFor(() => expect(buttonB).not.toBeDisabled());
  });
});
