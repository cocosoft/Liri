/**
 * CronExecutionHistory — Phase 0 / Task 0-2 + Task 2-2
 *
 * - 历史取自真实运行日志（全量 `/v1/cron/runs` 或按任务 `/v1/cron/:id/history`）；
 * - failed 状态如实显示失败；
 * - 展示运行日志中的指令快照 prompt；
 * - 支持分页 offset/limit。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { getRuns, getJobHistory } = vi.hoisted(() => ({
  getRuns: vi.fn(),
  getJobHistory: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));
vi.mock("../services/backgroundTaskService", () => ({
  cronService: { getRuns, getJobHistory },
}));
vi.mock("../stores/configStore", () => ({
  useConfigStore: () => ({
    config: { theme: "light" },
    loadConfig: vi.fn(),
  }),
}));

import CronExecutionHistory from "../components/Cron/CronExecutionHistory";

const task = {
  id: "job-a",
  name: "alpha",
  description: "alpha task",
  expression: "0 9 * * *",
  enabled: true,
  status: "idle" as const,
  scheduleMode: "cron" as const,
  silent: false,
};

const page = (overrides: Record<string, unknown> = {}) => ({
  entries: [
    {
      id: "run-1",
      jobId: "job-a",
      ts: Date.UTC(2026, 0, 1, 9, 0, 0),
      action: "finished",
      status: "failed",
      error: "boom",
      summary: "执行失败: boom",
      prompt: "巡检任务指令快照",
      runAtMs: Date.UTC(2026, 0, 1, 9, 0, 0),
      durationMs: 1500,
    },
  ],
  total: 1,
  offset: 0,
  limit: 20,
  hasMore: false,
  ...overrides,
});

beforeEach(() => {
  getRuns.mockReset();
  getJobHistory.mockReset();
});

describe("CronExecutionHistory（真实 runs + Task 2-2 分页）", () => {
  it("加载运行记录并显示任务名、失败状态、错误与指令快照", async () => {
    getRuns.mockResolvedValue(page());

    render(<CronExecutionHistory tasks={[task]} />);

    await waitFor(() => expect(getRuns).toHaveBeenCalled());
    expect((await screen.findAllByText("alpha")).length).toBeGreaterThan(0);
    expect(await screen.findByText("boom")).toBeInTheDocument();
    expect(await screen.findByText("巡检任务指令快照")).toBeInTheDocument();
    expect(
      (await screen.findAllByText("cron.statusFailed")).length,
    ).toBeGreaterThan(0);
  });

  it("支持下一页分页与按任务切换 history 端点", async () => {
    getRuns.mockResolvedValue(page({ total: 45, hasMore: true }));
    getJobHistory.mockResolvedValue(page({ total: 5, offset: 0 }));

    render(<CronExecutionHistory tasks={[task]} />);
    await waitFor(() =>
      expect(getRuns).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, offset: 0 }),
      ),
    );

    fireEvent.click(screen.getByText("cron.nextPage"));
    await waitFor(() =>
      expect(getRuns).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, offset: 20 }),
      ),
    );

    fireEvent.change(screen.getByLabelText("cron.filterByTask"), {
      target: { value: "job-a" },
    });
    await waitFor(() =>
      expect(getJobHistory).toHaveBeenCalledWith(
        "job-a",
        expect.objectContaining({ limit: 20, offset: 0 }),
      ),
    );
  });

  it("选中任务被删除后回退 All tasks 且不再请求已删除 history", async () => {
    getRuns.mockResolvedValue(page({ entries: [], total: 0, offset: 0 }));
    getJobHistory.mockResolvedValue(page({ total: 1, offset: 0 }));

    const { rerender } = render(<CronExecutionHistory tasks={[task]} />);
    await waitFor(() => expect(getRuns).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("cron.filterByTask"), {
      target: { value: "job-a" },
    });
    await waitFor(() => expect(getJobHistory).toHaveBeenCalledTimes(1));

    rerender(<CronExecutionHistory tasks={[]} />);
    await waitFor(() => expect(getRuns).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("cron.filterByTask")).toHaveValue("all");
    expect(getJobHistory).toHaveBeenCalledTimes(1);
  });

  it("total=0 时越界 offset 归零并从第一页重新加载（issue #2330）", async () => {
    getRuns
      .mockResolvedValueOnce(page({ total: 45, hasMore: true }))
      .mockResolvedValueOnce(
        page({ entries: [], total: 0, offset: 20, hasMore: false }),
      )
      .mockResolvedValueOnce(page({ total: 1, offset: 0 }));

    render(<CronExecutionHistory tasks={[task]} />);
    await waitFor(() =>
      expect(getRuns).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, offset: 0 }),
      ),
    );

    fireEvent.click(screen.getByText("cron.nextPage"));
    await waitFor(() =>
      expect(getRuns).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, offset: 20 }),
      ),
    );
    await waitFor(() =>
      expect(getRuns).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 20, offset: 0 }),
      ),
    );
    expect(await screen.findByText("boom")).toBeInTheDocument();
  });

  it("加载失败保留筛选控件并可重试", async () => {
    getRuns
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(page());

    render(<CronExecutionHistory tasks={[task]} />);

    expect(await screen.findByText("network down")).toBeInTheDocument();
    expect(screen.getByLabelText("cron.filterByTask")).toBeInTheDocument();

    fireEvent.click(screen.getByText("common.retry"));
    await waitFor(() => expect(getRuns).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByText("alpha")).length).toBeGreaterThan(0);
  });
});
