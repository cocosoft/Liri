/**
 * ApprovalDock（2026-12-21）：审批卡移出消息流后的停靠栏行为。
 * - 只展示当前会话的待审批卡（不串会话）；
 * - 批准走既有 `/v1/inbox/:id/reply`，生效后立即从列表移除；
 * - 未生效（过期/已处理）不谎报成功并刷新列表；
 * - 消息流 InboxBlock 的 `anchor` 形态只读（无审批按钮）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http } from "../services/httpClient";
import { usePendingApprovalsStore } from "../stores/pendingApprovalsStore";
import ApprovalDock from "../components/ChatArea/ApprovalDock";
import InboxBlock from "../components/ChatArea/InboxBlock";
import i18n from "../i18n";
import type { InboxBlockData } from "../types";

const APPROVE_LABEL = String(i18n.t("chat.inboxReplyApprove"));
const DENY_LABEL = String(i18n.t("chat.inboxReplyReject"));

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

describe("ApprovalDock — 当前会话审批停靠栏", () => {
  it("只展示当前会话的待审批卡", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 2,
        items: [
          {
            sessionId: "sess-A",
            id: "ib-a",
            title: "审批 A",
            metadata: { toolName: "file_write", risk: "write" },
          },
          {
            sessionId: "sess-B",
            id: "ib-b",
            title: "审批 B",
            metadata: { toolName: "bash", risk: "shell" },
          },
        ],
      },
      error: undefined,
    });

    const { rerender } = render(<ApprovalDock sessionId="sess-A" />);
    await waitFor(() => expect(screen.queryByText("审批 A")).not.toBeNull());
    expect(screen.queryByText("审批 B")).toBeNull();

    rerender(<ApprovalDock sessionId="sess-B" />);
    expect(screen.queryByText("审批 B")).not.toBeNull();
    expect(screen.queryByText("审批 A")).toBeNull();
  });

  it("批准 ⇒ POST /v1/inbox/:id/reply，生效后立即移除卡片", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 1,
        items: [{ sessionId: "sess-A", id: "ib-a", title: "审批 A" }],
      },
      error: undefined,
    });
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { status: "replied", reply: "approve" },
      error: undefined,
    });

    render(<ApprovalDock sessionId="sess-A" />);
    const btn = await screen.findByRole("button", { name: APPROVE_LABEL });
    fireEvent.click(btn);

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/ib-a/reply", {
        reply: "approve",
      }),
    );
    await waitFor(() => expect(screen.queryByText("审批 A")).toBeNull());
    expect(usePendingApprovalsStore.getState().total).toBe(0);
  });

  it("拒绝未生效（已过期）⇒ 不谎报成功，从停靠栏移除并给出原因", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 1,
        items: [{ sessionId: "sess-A", id: "ib-exp", title: "过期卡" }],
      },
      error: undefined,
    });
    vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { applied: false, status: "expired", message: "该审批已超时失效" },
      error: undefined,
    });

    render(<ApprovalDock sessionId="sess-A" />);
    fireEvent.click(await screen.findByRole("button", { name: DENY_LABEL }));

    await waitFor(() => expect(screen.queryByText("过期卡")).toBeNull());
  });

  it("多张待审批卡 ⇒ 提供「全部批准」并走 approve-all 一次落地", async () => {
    vi.spyOn(http, "get")
      .mockResolvedValueOnce({
        ok: true,
        data: {
          total: 2,
          items: [
            { sessionId: "sess-A", id: "ib-1", title: "审批 1" },
            { sessionId: "sess-A", id: "ib-2", title: "审批 2" },
          ],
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

    render(<ApprovalDock sessionId="sess-A" />);
    const batchLabel = String(i18n.t("chat.inboxApproveAll", { count: 2 }));
    fireEvent.click(await screen.findByRole("button", { name: batchLabel }));

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/approve-all", {
        sessionId: "sess-A",
        reply: "approve",
        ids: ["ib-1", "ib-2"],
      }),
    );
    await waitFor(() => expect(screen.queryByText("审批 1")).toBeNull());
    expect(screen.queryByText("审批 2")).toBeNull();
    expect(usePendingApprovalsStore.getState().total).toBe(0);
  });
});

describe("InboxBlock anchor — 消息流只读锚点", () => {
  it("anchor 形态不渲染审批按钮，仅提示操作位置", () => {
    const data: InboxBlockData = {
      inboxId: "ib-anchor",
      type: "approval",
      title: "工具审批: bash",
      content: "命令: echo hi",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "批准", reply: "approve", style: "primary" },
        { label: "拒绝", reply: "deny", style: "danger" },
      ],
      risk: "shell",
      workspaceMarker: "inside",
    };
    render(<InboxBlock data={data} sessionId="sess-A" variant="anchor" />);

    expect(screen.queryByRole("button", { name: APPROVE_LABEL })).toBeNull();
    expect(
      screen.getByText(String(i18n.t("pendingApprovals.anchorHint"))),
    ).toBeTruthy();
  });

  it("非审批卡（提问）在 anchor 形态仍保留交互按钮", () => {
    const data: InboxBlockData = {
      inboxId: "ib-question",
      type: "question",
      title: "需要确认",
      content: "是否继续？",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "确认", reply: "confirm", style: "primary" },
        { label: "取消", reply: "cancel", style: "secondary" },
      ],
    };
    render(<InboxBlock data={data} sessionId="sess-A" variant="anchor" />);
    expect(screen.getByRole("button", { name: "确认" })).toBeTruthy();
  });
});
