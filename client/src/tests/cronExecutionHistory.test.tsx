/**
 * CronExecutionHistory — Phase 0 / Task 0-2
 *
 * 历史不再从任务的 lastRun 推导，而是读取 /v1/cron/runs（cronService.getRuns）真实记录；
 * failed 状态必须如实显示失败（旧实现用 "error" 匹配导致失败显示成功）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const { getRuns } = vi.hoisted(() => ({ getRuns: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));
vi.mock("../services/backgroundTaskService", () => ({
  cronService: { getRuns },
}));
vi.mock("../stores/configStore", () => ({
  useConfigStore: () => ({
    config: { theme: "light" },
    loadConfig: vi.fn(),
  }),
}));

import CronExecutionHistory from "../components/Cron/CronExecutionHistory";

beforeEach(() => {
  getRuns.mockReset();
});

describe("CronExecutionHistory（真实 runs）", () => {
  it("从 API 加载运行记录并显示任务名、失败状态与错误", async () => {
    getRuns.mockResolvedValue({
      entries: [
        {
          id: "run-1",
          jobId: "job-a",
          ts: Date.UTC(2026, 0, 1, 9, 0, 0),
          action: "finished",
          status: "failed",
          error: "boom",
          summary: "执行失败: boom",
          runAtMs: Date.UTC(2026, 0, 1, 9, 0, 0),
          durationMs: 1500,
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      hasMore: false,
    });

    render(
      <CronExecutionHistory
        tasks={[
          {
            id: "job-a",
            name: "alpha",
            description: "alpha task",
            expression: "0 9 * * *",
            enabled: true,
            status: "idle",
            scheduleMode: "cron",
            silent: false,
          },
        ]}
      />,
    );

    await waitFor(() => expect(getRuns).toHaveBeenCalled());
    expect(await screen.findByText("alpha")).toBeInTheDocument();
    expect(await screen.findByText("boom")).toBeInTheDocument();
    expect(
      (await screen.findAllByText("cron.statusFailed")).length,
    ).toBeGreaterThan(0);
  });
});
