/**
 * TaskBoardPage 冒烟（WF-BMK-6）：加载派生卡片、认领动作带 expectedRevision、
 * 创建任务的字段映射、CAS 冲突提示。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";

const serviceMock = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  move: vi.fn(),
  act: vi.fn(),
}));

vi.mock("../services/planService", () => ({
  kanbanService: serviceMock,
}));

import TaskBoardPage from "../components/views/TaskBoardPage";

const card = {
  id: "kb_1",
  title: "实现任务板",
  description: "desc",
  columnId: "todo",
  priority: "high" as const,
  tags: ["team"],
  sortOrder: 1,
  createdAt: 1,
  updatedAt: 1,
  blockedBy: [],
  writeScopes: ["client/src"],
  revision: 2,
  status: "pending" as const,
  ready: true,
  writeScopeWarnings: [],
  teamId: "alpha",
};

const bodyText = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  serviceMock.list.mockResolvedValue([card]);
  serviceMock.create.mockResolvedValue(card);
  serviceMock.act.mockResolvedValue({ ...card, status: "in_progress" });
  window.confirm = () => true;
});

describe("TaskBoardPage", () => {
  it("加载卡片并展示派生状态/ready/依赖/团队；认领带 expectedRevision", async () => {
    render(<TaskBoardPage />);
    await waitFor(() => expect(bodyText()).toContain("实现任务板"));
    expect(bodyText()).toContain("就绪");
    expect(bodyText()).toContain("alpha");

    const claimBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("认领"),
    );
    expect(claimBtn).toBeTruthy();
    fireEvent.click(claimBtn!);
    await waitFor(() =>
      expect(serviceMock.act).toHaveBeenCalledWith("kb_1", "claim", 2),
    );
  });

  it("创建任务映射字段（标题/优先级/团队/依赖/写范围）", async () => {
    render(<TaskBoardPage />);
    await waitFor(() => expect(bodyText()).toContain("实现任务板"));

    const inputs = document.querySelectorAll("input");
    fireEvent.change(inputs[0]!, { target: { value: "新任务" } });
    fireEvent.change(inputs[2]!, { target: { value: "beta" } });
    fireEvent.change(inputs[3]!, { target: { value: "kb_1, kb_2" } });
    fireEvent.change(inputs[4]!, { target: { value: "src/a, src/b" } });

    const createBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "创建任务",
    );
    fireEvent.click(createBtn!);
    await waitFor(() =>
      expect(serviceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "新任务",
          columnId: "todo",
          priority: "medium",
          teamId: "beta",
          blockedBy: ["kb_1", "kb_2"],
          writeScopes: ["src/a", "src/b"],
        }),
      ),
    );
  });

  it("CAS 冲突显示本地化提示", async () => {
    serviceMock.act.mockRejectedValueOnce(
      new Error("TEAM_TASK_STALE_REVISION: 任务已被其他请求修改"),
    );
    render(<TaskBoardPage />);
    await waitFor(() => expect(bodyText()).toContain("实现任务板"));
    const claimBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("认领"),
    );
    fireEvent.click(claimBtn!);
    await waitFor(() =>
      expect(bodyText()).toContain("任务已被其他操作修改，请刷新后重试"),
    );
  });
});
