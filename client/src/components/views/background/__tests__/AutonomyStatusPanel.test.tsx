/**
 * O1-2：人类触发 AlwaysOn 项目立即运行（UI 入口）
 *
 * 钉住：
 * ① 项目行「立即运行」按钮 POST `/v1/autonomy/projects/:id/run` 并刷新状态；
 * ② 触发失败 ⇒ 可见错误提示，不静默；
 * ③ 未注册/已暂停项目禁用按钮（硬门控不允许，避免误导）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));

vi.mock("../../../../services/httpClient", () => ({
  httpLegacy: { get: mocks.get, post: mocks.post },
  HTTPClientError: class HTTPClientError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("../../../../utils/handleError", () => ({
  handleClientError: () => undefined,
}));

import AutonomyStatusPanel from "../AutonomyStatusPanel";

function status(overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    enabled: true,
    running: true,
    projects: [
      {
        projectId: "p/1",
        name: "Demo",
        path: "/repo/demo",
        enabled: true,
        registered: true,
        running: true,
        todayCount: 0,
        dailyBudget: 4,
        lastRunAt: null,
        nextEligibleAt: null,
        lastGate: { passed: false, reason: "recent_user_msg", at: 1 },
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.get.mockReset();
  mocks.post.mockReset();
});

describe("AutonomyStatusPanel human trigger", () => {
  it("点击立即运行 ⇒ POST 编码后的项目 run 端点并刷新状态", async () => {
    mocks.get.mockResolvedValue(status());
    mocks.post.mockResolvedValue({ status: "accepted" });
    render(<AutonomyStatusPanel />);

    const button = await screen.findByRole("button", {
      name: "backgroundStatus.autonomyRunNow",
    });
    fireEvent.click(button);

    await waitFor(() => {
      expect(mocks.post).toHaveBeenCalledWith(
        "/v1/autonomy/projects/p%2F1/run"
      );
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  });

  it("触发失败 ⇒ 显示可见错误", async () => {
    mocks.get.mockResolvedValue(status());
    mocks.post.mockRejectedValue(new Error("gate_rejected"));
    render(<AutonomyStatusPanel />);

    const button = await screen.findByRole("button", {
      name: "backgroundStatus.autonomyRunNow",
    });
    fireEvent.click(button);

    expect(
      await screen.findByText(
        'backgroundStatus.autonomyTriggerFailed:{"error":"gate_rejected"}'
      )
    ).toBeTruthy();
  });

  it("未注册/已暂停项目 ⇒ 按钮禁用", async () => {
    mocks.get.mockResolvedValue(
      status({
        projects: [
          {
            projectId: "p-paused",
            name: "Paused",
            path: "/repo/paused",
            enabled: false,
            registered: true,
            running: false,
            todayCount: 0,
            dailyBudget: 4,
            lastRunAt: null,
            nextEligibleAt: null,
            lastGate: null,
          },
        ],
      })
    );
    render(<AutonomyStatusPanel />);

    const button = await screen.findByRole("button", {
      name: "backgroundStatus.autonomyRunNow",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});
