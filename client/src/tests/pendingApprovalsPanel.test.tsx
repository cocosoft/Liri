// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 全局待审批入口（2026-12-12）
 *
 * 台账 2026-12-02：`POST /v1/tools/:name/execute` 等**非聊天回合**的调用触发审批时，
 * 后端照常建卡，但前端只在聊天消息流里渲染（`InboxBlock` 按 sessionId 取数）⇒
 * 这类卡在 UI 上没有任何入口。本组用例钉住全局面板的行为：
 * - 列表按**全局口径**取数（不带 sessionId）；
 * - 批准/拒绝走既有 `POST /v1/inbox/:id/reply`，生效后移除该卡；
 * - 回复未生效（过期/已处理，HTTP 200）时**不谎报成功**，卡保留。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { http } from "../services/httpClient";
import { usePendingApprovalsStore } from "../stores/pendingApprovalsStore";
import PendingApprovalsPanel from "../components/views/PendingApprovalsPanel";
import i18n from "../i18n";

const APPROVE_LABEL = String(i18n.t("chat.inboxReplyApprove"));
const DENY_LABEL = String(i18n.t("chat.inboxReplyReject"));

function inboxItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "ib-1",
    title: "需要审批：powershell 删除目录",
    message: "命令：rm -rf C:\\tmp\\x",
    sessionId: "session_api_1",
    status: "pending",
    createdAt: Date.UTC(2026, 11, 12, 3, 0, 0),
    metadata: { toolName: "powershell" },
    ...overrides,
  };
}

beforeEach(() => {
  usePendingApprovalsStore.setState({
    panelOpen: false,
    items: [],
    total: 0,
    loading: false,
    loadFailed: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PendingApprovalsPanel — 全局待审批入口", () => {
  it("打开面板 ⇒ 全量列出待审批（请求不带 sessionId）", async () => {
    const getSpy = vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: { total: 1, items: [inboxItem()] },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    expect(await screen.findByText(/需要审批：powershell/)).toBeTruthy();
    expect(screen.getByText(/session_api_1/)).toBeTruthy();
    expect(screen.getByText("powershell")).toBeTruthy();

    const url = String(getSpy.mock.calls[0]?.[0] ?? "");
    expect(url).toContain("/v1/inbox?");
    expect(url).toContain("type=approval");
    // 全局口径：不得按会话过滤（否则 API 直调的卡仍看不见）
    expect(url).not.toContain("sessionId=");
  });

  it("固定展示风险级与工作区内外标记（来自 inbox metadata）", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 1,
        items: [
          inboxItem({
            metadata: {
              toolName: "file_write",
              risk: "write",
              workspaceMarker: "outside",
            },
          }),
        ],
      },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    expect(
      await screen.findByText(String(i18n.t("chat.inboxRiskWrite"))),
    ).toBeTruthy();
    expect(
      screen.getByText(String(i18n.t("chat.inboxWorkspaceOutside"))),
    ).toBeTruthy();
  });

  it("点击批准 ⇒ POST /v1/inbox/:id/reply，生效后从列表移除", async () => {
    vi.spyOn(http, "get")
      .mockResolvedValueOnce({
        ok: true,
        data: { total: 1, items: [inboxItem()] },
        error: undefined,
      })
      // 回复生效后的静默对齐（列表已空）
      .mockResolvedValue({
        ok: true,
        data: { total: 0, items: [] },
        error: undefined,
      });
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { status: "replied", reply: "approve" },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    const approveBtn = await screen.findByRole("button", {
      name: APPROVE_LABEL,
    });
    fireEvent.click(approveBtn);

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/ib-1/reply", {
        reply: "approve",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/需要审批：powershell/)).toBeNull(),
    );
    expect(usePendingApprovalsStore.getState().total).toBe(0);
  });

  it("回复未生效（HTTP 200 + applied:false）⇒ 不谎报成功，卡片保留", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: { total: 1, items: [inboxItem()] },
      error: undefined,
    });
    vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { applied: false, status: "expired", message: "该审批已超时失效" },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    const denyBtn = await screen.findByRole("button", { name: DENY_LABEL });
    fireEvent.click(denyBtn);

    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith("/v1/inbox/ib-1/reply", {
        reply: "deny",
      }),
    );
    // 未生效 ⇒ 卡片不得消失（否则界面谎报"已处理"），并就地给出原因
    await waitFor(() =>
      expect(screen.queryByText(/需要审批：powershell/)).not.toBeNull(),
    );
    expect(screen.getByText(/该审批已超时失效/)).toBeTruthy();
    expect(usePendingApprovalsStore.getState().total).toBe(1);
  });

  it("列表为空 ⇒ 显示空态（不是错误态）", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: { total: 0, items: [] },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    expect(
      await screen.findByText(String(i18n.t("pendingApprovals.empty"))),
    ).toBeTruthy();
    expect(usePendingApprovalsStore.getState().loadFailed).toBe(false);
  });

  it("同会话多张卡 ⇒ 分组内「全部批准」走 approve-all 一次落地", async () => {
    vi.spyOn(http, "get")
      .mockResolvedValueOnce({
        ok: true,
        data: {
          total: 2,
          items: [inboxItem({ id: "ib-1" }), inboxItem({ id: "ib-2" })],
        },
        error: undefined,
      })
      .mockResolvedValue({
        ok: true,
        data: { total: 0, items: [] },
        error: undefined,
      });
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { applied: true, resolved: ["ib-1", "ib-2"] },
      error: undefined,
    });

    render(<PendingApprovalsPanel />);
    act(() => {
      usePendingApprovalsStore.getState().openPanel();
    });

    const batchLabel = String(i18n.t("chat.inboxApproveAll", { count: 2 }));
    fireEvent.click(await screen.findByRole("button", { name: batchLabel }));

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/approve-all", {
        sessionId: "session_api_1",
        reply: "approve",
        ids: ["ib-1", "ib-2"],
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/需要审批：powershell/)).toBeNull(),
    );
    expect(usePendingApprovalsStore.getState().total).toBe(0);
  });
});
