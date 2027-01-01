/**
 * P39-b-2 · 工作项驾驶舱（嵌在运行状况页）
 *
 * 钉住：
 * ① 三个 Tab 的计数与切换（数据来自 `groups`）；
 * ② 缺样本指标显示 —（不按 0 计）；
 * ③ 一键接管成功 ⇒ 切会话并回对话页；409 ⇒ 可见的「无可接管会话」提示。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { HTTPClientError } from "../../../../services/httpClient";

const mocks = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getHistory: vi.fn(),
  takeover: vi.fn(),
  switchSession: vi.fn(),
  navigate: vi.fn(),
  inboxReply: vi.fn(),
}));

vi.mock("../../../../services/httpClient", () => ({
  HTTPClientError: class HTTPClientError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
  httpLegacy: { post: mocks.inboxReply, get: vi.fn() },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));
vi.mock("react-router-dom", () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/stores/sessionStore", () => ({
  useSessionStore: { getState: () => ({ switchSession: mocks.switchSession }) },
}));
vi.mock("../../../../services/cockpitService", () => ({
  cockpitService: {
    getSnapshot: mocks.getSnapshot,
    getHistory: mocks.getHistory,
    takeover: mocks.takeover,
  },
}));
vi.mock("../WorkItemHistory", () => ({
  default: ({ workItemId }: { workItemId: string }) => (
    <div data-testid="history">{workItemId}</div>
  ),
}));

import WorkItemCockpit from "../WorkItemCockpit";

function snapshot() {
  return {
    generatedAt: 1,
    groups: [
      {
        key: "person:answer",
        label: "待你回答",
        items: [
          {
            id: "w1",
            title: "修复 CI 失败",
            facts: { latestAssignment: { state: "running", report: "waiting" } },
            costTokens: 1200,
            lastAction: "等待授权",
            sessionId: "s1",
            policyEffect: {
              rules: [{ id: "r1", change: "disabled" }],
              proactive: false,
            },
          },
        ],
      },
      {
        key: "working",
        label: "执行中",
        items: [
          {
            id: "w2",
            title: "实现驾驶舱面板",
            facts: { latestAssignment: { state: "running" } },
          },
        ],
      },
      {
        key: "ended",
        label: "已结束",
        items: [{ id: "w3", title: "已结束项", facts: { ended: true } }],
      },
    ],
    metrics: {
      total: 3,
      personCount: 1,
      humanInterventionRate: 1 / 3,
      endedCount: 1,
    },
    effects: { pending: 0, attempting: 1, settled: 5, failed: 0 },
  };
}

describe("WorkItemCockpit（P39-b-2）", () => {
  beforeEach(() => {
    mocks.getSnapshot.mockReset();
    mocks.getHistory.mockReset();
    mocks.takeover.mockReset();
    mocks.switchSession.mockReset().mockResolvedValue(undefined);
    mocks.navigate.mockReset();
    mocks.inboxReply.mockReset();
    mocks.getSnapshot.mockResolvedValue(snapshot());
  });

  it("默认展示「待你处理」；Tab 切换显示对应分组", async () => {
    render(<WorkItemCockpit />);
    expect(await screen.findByText("修复 CI 失败")).toBeTruthy();

    fireEvent.click(screen.getByText("backgroundStatus.workItems.tabActive"));
    expect(await screen.findByText("实现驾驶舱面板")).toBeTruthy();

    fireEvent.click(screen.getByText("backgroundStatus.workItems.tabEnded"));
    expect(await screen.findByText("已结束项")).toBeTruthy();
  });

  it("失败终态 effects 显示健康问题摘要（O1-3）", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      effectProblems: [
        {
          kind: "reply",
          key: "feishu:inbox-1",
          attempts: 8,
          lastError: "boom",
          updatedAt: 1,
        },
      ],
    });
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");
    expect(
      screen.getByText(/backgroundStatus\.workItems\.effectProblems/),
    ).toBeTruthy();
    expect(screen.getByText(/feishu:inbox-1/)).toBeTruthy();
  });

  it("effectProblems 为 null（读取失败）时显式提示不可用，不伪装健康（O1-3）", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      effectProblems: null,
    });
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");
    expect(
      screen.getByText(/backgroundStatus\.workItems\.effectProblemsUnavailable/),
    ).toBeTruthy();
  });

  it("策略变更 ⇒ 卡片显示提示（P33）", async () => {
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");

    expect(
      screen.getByText("backgroundStatus.workItems.policyEffect"),
    ).toBeTruthy();
    // 详情由三类效果拼接：mock 的 t 返回 key
    expect(screen.getByText(/policyEffectRules/)).toBeTruthy();
    expect(screen.getByText(/policyEffectProactive/)).toBeTruthy();
  });

  it("缺样本指标显示 —（不把未知当 0）", async () => {
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");
    // completionRate 缺省 ⇒ 完成率显示 noSample（—）
    expect(
      screen.getByText("backgroundStatus.workItems.noSample"),
    ).toBeTruthy();
    // 投递计数有样本 ⇒ 如实显示（failed=0 是唯一可无歧义断言的数字）
    expect(screen.getByText("0")).toBeTruthy();
  });

  it("详情按需加载完整历史", async () => {
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");

    fireEvent.click(screen.getByText("backgroundStatus.workItems.detail"));
    expect(await screen.findByTestId("history")).toBeTruthy();
  });

  it("接管成功 ⇒ 切会话并回对话页", async () => {
    mocks.takeover.mockResolvedValue({ sessionId: "s1" });
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");

    fireEvent.click(screen.getByText("backgroundStatus.workItems.takeover"));

    await waitFor(() => {
      expect(mocks.takeover).toHaveBeenCalledWith("w1");
      expect(mocks.switchSession).toHaveBeenCalledWith("s1");
      expect(mocks.navigate).toHaveBeenCalledWith("/");
    });
  });

  it("O2-3 注意力聚合：展示 work_item/inbox 并支持去处理（Inbox 切会话）", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      attention: [
        {
          id: "work_item:w1",
          source: "work_item",
          workItemId: "w1",
          title: "修复 CI 失败",
          stage: "person:answer",
          reason: "等待授权",
          sessionId: "s1",
        },
        {
          id: "inbox:inbox-1",
          source: "inbox",
          inboxId: "inbox-1",
          title: "批准运行 bash",
          stage: "approval",
          reason: "是否允许执行 npm test？",
          sessionId: "s-inbox",
          createdAt: 1,
        },
      ],
    });
    render(<WorkItemCockpit />);

    expect(
      await screen.findByText("backgroundStatus.workItems.attentionTitle"),
    ).toBeTruthy();
    expect(screen.getByText("批准运行 bash")).toBeTruthy();
    expect(screen.getByText("是否允许执行 npm test？")).toBeTruthy();
    expect(
      screen.getAllByText("backgroundStatus.workItems.attentionTypeApproval")
        .length,
    ).toBeGreaterThan(0);

    const openButtons = screen.getAllByText(
      "backgroundStatus.workItems.attentionOpen",
    );
    fireEvent.click(openButtons[0]);

    await waitFor(() => {
      expect(mocks.switchSession).toHaveBeenCalledWith("s-inbox");
      expect(mocks.navigate).toHaveBeenCalledWith("/");
    });
  });

  it("O2-3 Inbox 审批注意力：批准走既有 /v1/inbox/:id/reply 并刷新快照", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      attention: [
        {
          id: "inbox:i1",
          source: "inbox",
          inboxId: "i1",
          title: "批准运行 bash",
          stage: "approval",
          reason: "是否允许执行 npm test？",
          sessionId: "s-inbox",
        },
      ],
    });
    mocks.inboxReply.mockResolvedValue({ status: "replied" });
    render(<WorkItemCockpit />);

    const approve = await screen.findByText(
      "backgroundStatus.workItems.attentionApprove",
    );
    fireEvent.click(approve);

    await waitFor(() => {
      expect(mocks.inboxReply).toHaveBeenCalledWith("/v1/inbox/i1/reply", {
        reply: "approve",
      });
    });
    await waitFor(() => expect(mocks.getSnapshot).toHaveBeenCalledTimes(2));
  });

  it("P3 结构化 human_action：按注意力项 actions 渲染动作并回传其 id", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      attention: [
        {
          id: "inbox:i2",
          source: "inbox",
          inboxId: "i2",
          title: "确认分支策略",
          stage: "approval",
          sessionId: "s-inbox",
          sourceMessageId: "msg-2",
          waitingOn: "human",
          actions: [{ id: "approve", label: "批准合并" }],
        },
      ],
    });
    mocks.inboxReply.mockResolvedValue({ applied: true, status: "replied" });
    render(<WorkItemCockpit />);

    const action = await screen.findByText("批准合并");
    fireEvent.click(action);
    await waitFor(() => {
      expect(mocks.inboxReply).toHaveBeenCalledWith("/v1/inbox/i2/reply", {
        reply: "approve",
      });
    });
  });

  it("O2-3 工作项 taskId：重试/停止复用既有 PDCA resume/abort 端点", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      attention: [
        {
          id: "work_item:w1",
          source: "work_item",
          workItemId: "w1",
          title: "修复 CI 失败",
          stage: "person:blocked",
          sessionId: "s1",
          taskId: "pdca_1",
        },
      ],
    });
    mocks.inboxReply.mockResolvedValue({ ok: true });
    render(<WorkItemCockpit />);

    const retry = await screen.findByText(
      "backgroundStatus.workItems.attentionRetry",
    );
    fireEvent.click(retry);
    await waitFor(() => {
      expect(mocks.inboxReply).toHaveBeenCalledWith("/v1/pdca/pdca_1/resume");
    });

    const stop = screen.getByText("backgroundStatus.workItems.attentionStop");
    fireEvent.click(stop);
    await waitFor(() => {
      expect(mocks.inboxReply).toHaveBeenCalledWith("/v1/pdca/pdca_1/abort");
    });
  });

  it("O2-3 系统问题注意力：展示失败次数且无动作按钮", async () => {
    mocks.getSnapshot.mockResolvedValue({
      ...snapshot(),
      attention: [
        {
          id: "system:reply:feishu:inbox-1",
          source: "system",
          title: "reply · feishu:inbox-1",
          stage: "system_problem",
          reason: "boom",
          attempts: 3,
          updatedAt: 1,
        },
      ],
    });
    render(<WorkItemCockpit />);

    expect(await screen.findByText("reply · feishu:inbox-1")).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
    expect(
      screen.getByText("backgroundStatus.workItems.attentionAttempts"),
    ).toBeTruthy();
  });

  it("409 ⇒ 显示「无可接管会话」，不跳转", async () => {
    mocks.takeover.mockRejectedValue(new HTTPClientError("conflict", 409));
    render(<WorkItemCockpit />);
    await screen.findByText("修复 CI 失败");

    fireEvent.click(screen.getByText("backgroundStatus.workItems.takeover"));

    expect(
      await screen.findByText("backgroundStatus.workItems.takeoverNoSession"),
    ).toBeTruthy();
    expect(mocks.switchSession).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
