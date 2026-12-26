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
  serviceMock.move.mockResolvedValue(undefined);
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

    fireEvent.change(document.querySelector('input[aria-label="标题"]')!, {
      target: { value: "新任务" },
    });
    fireEvent.change(document.querySelector('input[aria-label="团队 ID"]')!, {
      target: { value: "beta" },
    });
    fireEvent.change(
      document.querySelector('input[aria-label="依赖任务 ID（逗号分隔）"]')!,
      { target: { value: "kb_1, kb_2" } },
    );
    fireEvent.change(
      document.querySelector('input[aria-label="写范围（逗号分隔）"]')!,
      { target: { value: "src/a, src/b" } },
    );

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

  it("支持团队/状态/认领者/仅就绪筛选并可清除", async () => {
    const second = {
      ...card,
      id: "kb_2",
      title: "第二任务",
      teamId: "beta",
      status: "completed" as const,
      columnId: "done",
      ready: false,
      ownerName: "worker@beta",
    };
    serviceMock.list.mockResolvedValue([card, second]);
    render(<TaskBoardPage />);
    await waitFor(() => expect(bodyText()).toContain("第二任务"));

    fireEvent.change(
      document.querySelector('input[aria-label="按团队筛选"]')!,
      { target: { value: "alpha" } },
    );
    await waitFor(() => expect(bodyText()).not.toContain("第二任务"));
    expect(bodyText()).toContain("实现任务板");

    fireEvent.click(
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "清除筛选",
      )!,
    );
    await waitFor(() => expect(bodyText()).toContain("第二任务"));

    fireEvent.change(
      document.querySelector('select[aria-label="按状态筛选"]')!,
      { target: { value: "completed" } },
    );
    await waitFor(() => expect(bodyText()).not.toContain("实现任务板"));
    expect(bodyText()).toContain("第二任务");

    fireEvent.click(
      [...document.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "清除筛选",
      )!,
    );
    fireEvent.click(
      [...document.querySelectorAll("label")]
        .find((label) => label.textContent?.includes("仅看就绪"))!
        .querySelector("input")!,
    );
    await waitFor(() => expect(bodyText()).not.toContain("第二任务"));
    expect(bodyText()).toContain("实现任务板");
  });

  it("拖拽卡片到目标列触发 move", async () => {
    render(<TaskBoardPage />);
    await waitFor(() => expect(bodyText()).toContain("实现任务板"));
    const cardEl = document.querySelector('[data-card-id="kb_1"]')!;
    const targetColumn = document.querySelector('[data-column="done"]')!;
    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: (key: string, value: string) => {
        store.set(key, value);
      },
      getData: (key: string) => store.get(key) ?? "",
    };
    fireEvent.dragStart(cardEl, { dataTransfer });
    fireEvent.dragOver(targetColumn, { dataTransfer });
    fireEvent.drop(targetColumn, { dataTransfer });
    await waitFor(() =>
      expect(serviceMock.move).toHaveBeenCalledWith("kb_1", "done"),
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
