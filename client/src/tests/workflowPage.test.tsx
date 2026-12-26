/**
 * WorkflowPage 冒烟（Phase 1 Task 1-4）：加载模板/运行历史、校验、保存、运行调用真实 service。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";

const serviceMock = vi.hoisted(() => ({
  getWorkflowTemplates: vi.fn(),
  getWorkflowRuns: vi.fn(),
  validateWorkflowTemplate: vi.fn(),
  createWorkflowTemplate: vi.fn(),
  updateWorkflowTemplate: vi.fn(),
  deleteWorkflowTemplate: vi.fn(),
  runWorkflowTemplate: vi.fn(),
}));

vi.mock("../services/workspaceService", () => ({
  workspaceService: serviceMock,
}));

import WorkflowPage from "../components/views/WorkflowPage";

const template = {
  id: "user_1",
  name: "示例模板",
  description: "desc",
  category: "custom",
  steps: [{ id: "a", name: "A", description: "A", type: "auto", tool: "grep" }],
  author: "user",
  isPublic: false,
  usageCount: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const bodyText = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  serviceMock.getWorkflowTemplates.mockResolvedValue([template]);
  serviceMock.getWorkflowRuns.mockResolvedValue({
    runs: [
      {
        runId: "wf_1",
        sessionId: "s1",
        workflow: "template:user_1",
        providerId: "p",
        startedAt: 1000,
        durationMs: 20,
        stopReason: "completed",
        completedSteps: 1,
      },
    ],
  });
  serviceMock.validateWorkflowTemplate.mockResolvedValue({
    valid: true,
    errors: [],
  });
  serviceMock.createWorkflowTemplate.mockResolvedValue(template);
  serviceMock.updateWorkflowTemplate.mockResolvedValue(template);
  serviceMock.deleteWorkflowTemplate.mockResolvedValue({ success: true });
  serviceMock.runWorkflowTemplate.mockResolvedValue({
    success: true,
    completedSteps: ["a"],
  });
});

describe("WorkflowPage", () => {
  it("加载模板与最近运行；选择模板后校验/运行调用 service", async () => {
    render(<WorkflowPage />);
    await waitFor(() => expect(bodyText()).toContain("示例模板"));
    expect(bodyText()).toContain("template:user_1");

    fireEvent.click(document.querySelector("button")!);
    const templateButton = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("示例模板"),
    );
    expect(templateButton).toBeTruthy();
    fireEvent.click(templateButton!);

    const validateBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("校验"),
    );
    fireEvent.click(validateBtn!);
    await waitFor(() =>
      expect(serviceMock.validateWorkflowTemplate).toHaveBeenCalledTimes(1),
    );
    expect(serviceMock.validateWorkflowTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "示例模板" }),
    );

    const runBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("立即运行"),
    );
    fireEvent.click(runBtn!);
    await waitFor(() =>
      expect(serviceMock.runWorkflowTemplate).toHaveBeenCalledWith(
        "user_1",
        {},
      ),
    );
  });

  it("运行历史可查看详情并重跑（新建运行调用 runWorkflowTemplate）", async () => {
    render(<WorkflowPage />);
    await waitFor(() => expect(bodyText()).toContain("template:user_1"));
    expect(bodyText()).toContain("查看详情");

    const rerunBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "重跑",
    );
    expect(rerunBtn).toBeTruthy();
    fireEvent.click(rerunBtn!);
    await waitFor(() =>
      expect(serviceMock.runWorkflowTemplate).toHaveBeenCalledWith(
        "user_1",
        {},
      ),
    );
    await waitFor(() => expect(bodyText()).toContain("已创建新的运行"));
  });

  it("运行历史展示步骤明细与根因候选，并支持状态/工作流筛选与分页", async () => {
    serviceMock.getWorkflowRuns.mockResolvedValue({
      runs: [
        {
          runId: "wf_fail",
          sessionId: "s1",
          workflow: "template:user_1",
          providerId: "p",
          startedAt: 1000,
          durationMs: 40,
          stopReason: "error",
          completedSteps: 0,
          failedStep: "fetch",
          error: "timeout",
          steps: [
            {
              stepId: "fetch",
              tool: "web:fetch",
              outcome: "failed",
              durationMs: 30,
              attempts: 3,
              synthesized: true,
              error: "timeout",
            },
          ],
          rootCauseCandidates: [
            {
              nodeId: "fetch",
              score: 0.8,
              distance: 0,
              pathEvidenceRefs: ["run:wf_fail#step:fetch"],
            },
          ],
        },
      ],
      total: 25,
    });
    render(<WorkflowPage />);
    await waitFor(() => expect(bodyText()).toContain("fetch"));
    expect(bodyText()).toContain("尝试次数 3");
    expect(bodyText()).toContain("强制结算");
    expect(bodyText()).toContain("根因候选");
    expect(bodyText()).toContain("共 25 条");

    fireEvent.change(
      document.querySelector('select[aria-label="按状态筛选"]')!,
      { target: { value: "error" } },
    );
    await waitFor(() =>
      expect(serviceMock.getWorkflowRuns).toHaveBeenCalledWith({
        limit: 20,
        offset: 0,
        status: "error",
      }),
    );
    fireEvent.change(
      document.querySelector('input[aria-label="按工作流筛选"]')!,
      { target: { value: "template:user_1" } },
    );
    await waitFor(() =>
      expect(serviceMock.getWorkflowRuns).toHaveBeenCalledWith({
        limit: 20,
        offset: 0,
        status: "error",
        workflow: "template:user_1",
      }),
    );
    const nextBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "下一页",
    );
    expect(nextBtn).toBeTruthy();
    fireEvent.click(nextBtn!);
    await waitFor(() =>
      expect(serviceMock.getWorkflowRuns).toHaveBeenCalledWith({
        limit: 20,
        offset: 20,
        status: "error",
        workflow: "template:user_1",
      }),
    );
  });

  it("新建模板保存调用 createWorkflowTemplate", async () => {
    render(<WorkflowPage />);
    await waitFor(() => expect(bodyText()).toContain("示例模板"));
    const newBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新建模板"),
    );
    fireEvent.click(newBtn!);

    const nameInput = document.querySelector("input") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "新模板" } });
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: JSON.stringify(template.steps) },
    });

    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存",
    );
    fireEvent.click(saveBtn!);
    await waitFor(() =>
      expect(serviceMock.createWorkflowTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ name: "新模板", category: "custom" }),
      ),
    );
  });
});
