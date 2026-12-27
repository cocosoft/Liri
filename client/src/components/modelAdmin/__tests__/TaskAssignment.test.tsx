import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import type { ModelInfo } from "../../../types";

const tMock = vi.hoisted(
  () => (key: string, vars?: Record<string, unknown>) =>
    vars?.name ? `${key}:${String(vars.name)}` : key,
);

const modelServiceMock = vi.hoisted(() => ({
  list: vi.fn(),
}));

const modelSwitchServiceMock = vi.hoisted(() => ({
  getTasksWithSources: vi.fn(),
  saveTasks: vi.fn(),
  getTaskDefinitions: vi.fn(),
  getPhaseMapping: vi.fn(),
  savePhaseMapping: vi.fn(),
}));

vi.mock("../../../services/modelService", () => ({
  modelService: modelServiceMock,
}));
vi.mock("../../../services/modelSwitchService", () => ({
  modelSwitchService: modelSwitchServiceMock,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import TaskAssignment from "../TaskAssignment";

const activeModel: ModelInfo = {
  id: "uuid-active",
  modelId: "active-model",
  name: "Active Model",
  provider: "Provider A",
  providerId: "p-1",
  type: "chat",
  context_length: 128000,
  enabled: true,
  requiresAuth: true,
};

const disabledModel: ModelInfo = {
  id: "uuid-disabled",
  modelId: "disabled-model",
  name: "Disabled Model",
  provider: "Provider A",
  providerId: "p-1",
  type: "chat",
  context_length: 128000,
  enabled: false,
  requiresAuth: true,
};

const orphanTasks = {
  default: "uuid-active",
  generator: "uuid-gone",
  verifier: "uuid-disabled",
};
const orphanNames = {
  "uuid-gone": "Gone Model",
  "uuid-disabled": "Disabled Model",
};

beforeEach(() => {
  vi.clearAllMocks();
  modelServiceMock.list.mockResolvedValue([activeModel, disabledModel]);
  modelSwitchServiceMock.getTaskDefinitions.mockResolvedValue([]);
  modelSwitchServiceMock.getPhaseMapping.mockResolvedValue({
    plan: "uuid-disabled",
  });
  modelSwitchServiceMock.getTasksWithSources.mockResolvedValue({
    tasks: orphanTasks,
    sources: {},
    modelNames: orphanNames,
  });
  modelSwitchServiceMock.saveTasks.mockResolvedValue(undefined);
  modelSwitchServiceMock.savePhaseMapping.mockResolvedValue(undefined);
});

async function renderAssignment() {
  const utils = render(<TaskAssignment />);
  await waitFor(() => {
    expect(utils.container.querySelectorAll("select").length).toBe(6);
  });
  return utils;
}

describe("TaskAssignment — 不可用模型占位（Issue #149）", () => {
  it("角色 generator/verifier 指向缺失/禁用模型时保留真实值并显示禁用占位", async () => {
    const { container } = await renderAssignment();
    const selects = Array.from(
      container.querySelectorAll<HTMLSelectElement>("select"),
    );
    const generator = selects[0];
    const verifier = selects[1];

    expect(generator.value).toBe("uuid-gone");
    const goneOption = generator.querySelector<HTMLOptionElement>(
      'option[value="uuid-gone"]',
    );
    expect(goneOption).toBeTruthy();
    expect(goneOption?.disabled).toBe(true);
    expect(goneOption?.textContent).toContain("Gone Model");

    expect(verifier.value).toBe("uuid-disabled");
    const disabledOption = verifier.querySelector<HTMLOptionElement>(
      'option[value="uuid-disabled"]',
    );
    expect(disabledOption).toBeTruthy();
    expect(disabledOption?.disabled).toBe(true);
    expect(disabledOption?.textContent).toContain("Disabled Model");

    // 正常可用模型选项不回归
    expect(generator.querySelector('option[value="uuid-active"]')).toBeTruthy();
    expect(generator.querySelector('option[value="uuid-disabled"]')).toBeNull();
  });

  it("PDCA 阶段映射指向禁用模型时保留真实值并显示禁用占位", async () => {
    const { container } = await renderAssignment();
    const selects = Array.from(
      container.querySelectorAll<HTMLSelectElement>("select"),
    );
    // 顺序：generator / verifier / plan / do / check / act
    const plan = selects[2];

    expect(plan.value).toBe("uuid-disabled");
    const planOption = plan.querySelector<HTMLOptionElement>(
      'option[value="uuid-disabled"]',
    );
    expect(planOption).toBeTruthy();
    expect(planOption?.disabled).toBe(true);
    expect(planOption?.textContent).toContain("Disabled Model");
  });

  it("重置任务分工时同步刷新 modelNames", async () => {
    modelSwitchServiceMock.getTasksWithSources
      .mockResolvedValueOnce({
        tasks: orphanTasks,
        sources: {},
        modelNames: orphanNames,
      })
      .mockResolvedValueOnce({
        tasks: { default: "uuid-active", generator: "uuid-gone-2" },
        sources: {},
        modelNames: { "uuid-gone-2": "Fresh Model Name" },
      });

    const { container } = await renderAssignment();
    // 找到「恢复默认」按钮（tMock 返回原 key，按钮文本为 model.restoreDefault）
    const buttons = Array.from(container.querySelectorAll("button"));
    const resetBtn = buttons.find(
      (b) => b.textContent === "model.restoreDefault",
    );
    expect(resetBtn).toBeTruthy();
    fireEvent.click(resetBtn as HTMLButtonElement);

    await waitFor(() => {
      const selects = Array.from(
        container.querySelectorAll<HTMLSelectElement>("select"),
      );
      expect(selects[0].value).toBe("uuid-gone-2");
      const opt = selects[0].querySelector<HTMLOptionElement>(
        'option[value="uuid-gone-2"]',
      );
      expect(opt?.textContent).toContain("Fresh Model Name");
    });
  });
});
