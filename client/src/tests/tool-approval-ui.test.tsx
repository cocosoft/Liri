// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具执行审批链路 P2-3 — 前端审批 UI 测试
 *
 * 覆盖：
 * - ToolCallGroup 识别 pendingApproval → 渲染"⏳ 等待审批"徽标（P2-2）
 * - ToolCallGroup 无 pendingApproval → 不渲染徽标
 * - InboxBlock 批准按钮 → POST /v1/inbox/{id}/reply；续跑责任收敛后端（M2-T2.1），
 *   前端不再降级 sendMessage 续跑；U-06-4（2026-10-19）起也不再 sleep 3s 全量重拉，
 *   改由后端 `session:continued` 广播 + `useNotificationSSE` 统一刷新。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { http } from "../services/httpClient";
import { sessionService } from "../services/sessionService";
import { useChatStore } from "../stores/chat";
import { useToastStore } from "../stores/toastStore";

import InboxBlock from "../components/ChatArea/InboxBlock";
import ToolCallGroup from "../components/ChatArea/ToolCallGroup";
import ToolExecutionGroup from "../components/ChatArea/ToolExecutionGroup";
import type { InboxBlockData, MessageBlock, ToolCall } from "../types";
import i18n from "../i18n";

/**
 * 「批准（本次）」按钮的**实际渲染文案**。
 *
 * P0（2026-11-07，《权限与沙箱拉通方案》§2.2）：审批档位收敛为三档 + 拒绝，
 * `approve` 的文案由「批准」改为「仅这次执行」（i18n `chat.inboxReplyApprove`），
 * 以便用户看清作用域。测试直接取 i18n 值 ⇒ 文案调整后不会静默失配。
 */
const APPROVE_LABEL = String(i18n.t("chat.inboxReplyApprove"));

describe("ToolCallGroup 等待审批态（P2-2）", () => {
  it("pendingApproval=true → 渲染「⏳ 等待审批」徽标", () => {
    const toolCall: ToolCall = {
      id: "t1",
      name: "bash",
      arguments: { command: "rm -rf /tmp/abc" },
      status: "completed",
      pendingApproval: true,
    };
    render(<ToolCallGroup toolCall={toolCall} variant="card" />);
    expect(screen.getByText(/等待审批/)).toBeTruthy();
  });

  it("无 pendingApproval → 不渲染等待审批徽标", () => {
    const toolCall: ToolCall = {
      id: "t2",
      name: "bash",
      arguments: { command: "echo hi" },
      status: "completed",
    };
    render(<ToolCallGroup toolCall={toolCall} variant="card" />);
    expect(screen.queryByText(/等待审批/)).toBeNull();
  });
});

describe("ToolExecutionGroup 分组等待审批态（J-2.2）", () => {
  function makeBlocks(toolCall: ToolCall): MessageBlock[] {
    return [
      {
        id: "blk-tc",
        type: "tool_call",
        content: "",
        toolCall,
        isStreaming: false,
        toolCallId: toolCall.id,
        groupId: "grp-test",
      },
    ];
  }

  it("分组内 tool_call pendingApproval=true → 分组头渲染琥珀色「⏳ 等待审批」徽标", () => {
    const blocks = makeBlocks({
      id: "t3",
      name: "bash",
      arguments: { command: "sudo whoami" },
      status: "completed",
      pendingApproval: true,
    });
    render(<ToolExecutionGroup blocks={blocks} />);
    expect(screen.getByText(/等待审批/)).toBeTruthy();
  });

  it("分组内 tool_call 无 pendingApproval → 不渲染等待审批徽标", () => {
    const blocks = makeBlocks({
      id: "t4",
      name: "bash",
      arguments: { command: "echo hi" },
      status: "completed",
    });
    render(<ToolExecutionGroup blocks={blocks} />);
    expect(screen.queryByText(/等待审批/)).toBeNull();
  });
});

describe("ToolExecutionGroup 阶段树（2026-11-24）", () => {
  /**
   * 同一阶段内的思考与工具调用合并为一棵树：
   * 折叠态只有一行「过程 · N 步」，展开后思考作为树中的一个节点（可再展开全文）。
   */
  it("思考 + 工具调用同组 → 单行组头，展开后思考是树节点", () => {
    const blocks: MessageBlock[] = [
      {
        id: "blk-think",
        type: "thinking",
        content: "先确认当前实现\n第二行细节",
        isStreaming: false,
      },
      {
        id: "blk-tool",
        type: "tool_call",
        content: "",
        isStreaming: false,
        toolCall: {
          id: "t5",
          name: "glob",
          arguments: { pattern: "*.ts" },
          status: "completed",
        },
      },
    ];
    render(<ToolExecutionGroup blocks={blocks} />);

    const header = screen.getAllByRole("button")[0];
    // 2026-11-24（批次 1）：组头改为**语义统计**（glob ⇒ 搜索），不再显示"N 步"
    expect(header.textContent).toContain(
      String(i18n.t("chat.processStageLabel")),
    );
    expect(header.textContent).toContain(
      String(i18n.t("chat.processStatsSearches", { count: 1 })),
    );
    // 折叠态：思考节点与正文都不渲染
    expect(screen.queryByText(i18n.t("chat.thoughtProcess"))).toBeNull();

    fireEvent.click(header);
    const thinkingRow = screen.getByText(i18n.t("chat.thoughtProcess"));
    expect(thinkingRow).toBeTruthy();
    // 思考行默认只显示首行摘要，完整内容在 <pre> 里
    expect(document.querySelector("pre")).toBeNull();

    fireEvent.click(thinkingRow.closest("button")!);
    expect(document.querySelector("pre")?.textContent).toContain("第二行细节");
  });
});

describe("ToolExecutionGroup 语义统计与执行中图标（2026-11-24 · 批次 1）", () => {
  function tc(
    id: string,
    name: string,
    args: Record<string, unknown>,
    status: string,
    isStreaming?: boolean,
  ): MessageBlock {
    return {
      id: `blk-${id}`,
      type: "tool_call",
      content: "",
      isStreaming,
      toolCall: {
        id,
        name,
        arguments: args,
        status: status as ToolCall["status"],
      },
    };
  }

  it("组头显示编辑/读取/搜索/命令语义统计（不再显示工具调用数）", () => {
    const blocks: MessageBlock[] = [
      tc("c1", "file_read", { file_path: "/a.ts" }, "completed"),
      tc("c2", "file_read", { file_path: "/a.ts" }, "completed"),
      tc("c3", "grep", { pattern: "x" }, "completed"),
      tc("c4", "bash", { command: "ls" }, "completed"),
    ];
    render(<ToolExecutionGroup blocks={blocks} />);
    const header = screen.getAllByRole("button")[0];
    expect(header.textContent).toContain(
      String(i18n.t("chat.processStatsReadFiles", { count: 1 })),
    );
    expect(header.textContent).toContain(
      String(i18n.t("chat.processStatsSearches", { count: 1 })),
    );
    expect(header.textContent).toContain(
      String(i18n.t("chat.processStatsCommands", { count: 1 })),
    );
    // 旧口径已移除
    expect(header.textContent).not.toContain(
      String(i18n.t("chat.toolCallsCount", { count: 4 })),
    );
  });

  it("同组仍有 running 工具 ⇒ 显示进行中脉冲，不显示失败/完成图标", () => {
    const blocks: MessageBlock[] = [
      tc("f1", "bash", { command: "false" }, "failed"),
      tc("r1", "file_read", { file_path: "/a.ts" }, "running"),
    ];
    render(<ToolExecutionGroup blocks={blocks} />);
    const header = screen.getAllByRole("button")[0];
    expect(header.querySelector(".animate-pulse")).toBeTruthy();
    expect(header.textContent).not.toContain("❌");
    expect(header.textContent).not.toContain("✅");
  });

  it("消息级 isStreaming 兜底：块未带 isStreaming 的 running 仍判执行中", () => {
    const blocks: MessageBlock[] = [
      tc("f2", "bash", { command: "false" }, "failed"),
      tc("r2", "file_read", { file_path: "/b.ts" }, "running", undefined),
    ];
    render(<ToolExecutionGroup blocks={blocks} isStreaming />);
    const header = screen.getAllByRole("button")[0];
    expect(header.querySelector(".animate-pulse")).toBeTruthy();
    expect(header.textContent).not.toContain("❌");
  });
});

describe("ToolCallGroup 审批入口（2026-12-02：只保留审批卡）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pendingApproval + inboxId ⇒ 只有 ⏳ 徽标，不再渲染就地审批按钮", () => {
    const postSpy = vi
      .spyOn(http, "post")
      .mockResolvedValue({ ok: true, data: {}, error: undefined });
    const toolCall: ToolCall = {
      id: "t5",
      name: "bash",
      arguments: { command: "sudo whoami" },
      status: "completed",
      pendingApproval: true,
      inboxId: "ib-9",
    };
    render(<ToolCallGroup toolCall={toolCall} variant="card" />);

    expect(screen.getByText(/等待审批/)).toBeTruthy();
    expect(screen.queryByText(APPROVE_LABEL)).toBeNull();
    expect(postSpy).not.toHaveBeenCalled();
  });

  it("pendingApproval 但无 inboxId ⇒ 只有徽标，不渲染就地审批按钮", () => {
    const toolCall: ToolCall = {
      id: "t6",
      name: "bash",
      arguments: { command: "sudo whoami" },
      status: "completed",
      pendingApproval: true,
    };
    render(<ToolCallGroup toolCall={toolCall} variant="card" />);
    expect(screen.getByText(/等待审批/)).toBeTruthy();
    expect(screen.queryByText(APPROVE_LABEL)).toBeNull();
  });
});

describe("InboxBlock 批准续跑（P0-5 → M2-T2.1）", () => {
  let postSpy: ReturnType<typeof vi.fn>;
  let sendSpy: ReturnType<typeof vi.fn>;
  let getMessagesSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // 打桩 http.post（真实 http 对象单例，InboxBlock 引用同一对象）
    postSpy = vi
      .spyOn(http, "post")
      .mockResolvedValue({ ok: true, data: {}, error: undefined });
    // P1-1：卡片挂载时会查待审批数量（仅用于按钮显隐）—— 这里固定为"取数失败"，
    // 让本组用例聚焦单卡批准路径，不引入网络访问。
    vi.spyOn(http, "get").mockResolvedValue({
      ok: false,
      data: undefined,
      error: "mock",
    } as never);
    // 打桩 chat store 的 sendMessage——M2-T2.1 契约：前端不再降级触发 sendMessage，
    // 续跑责任收敛到后端（inbox-handlers fire-and-forget + events 尾部重建）
    sendSpy = vi
      .spyOn(useChatStore.getState(), "sendMessage")
      .mockResolvedValue(undefined);
    // 打桩延迟刷新（后端续跑落盘后展示结果）
    getMessagesSpy = vi
      .spyOn(sessionService, "getMessages")
      .mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("点击批准 → POST /v1/inbox/{id}/reply；不再 sendMessage；不再 sleep 3s 全量重拉", async () => {
    const data: InboxBlockData = {
      inboxId: "ib-1",
      type: "approval",
      title: "工具审批: bash",
      content: "命令: rm -rf /tmp/abc",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "批准", reply: "approve", style: "primary" },
        { label: "拒绝", reply: "deny", style: "danger" },
      ],
    };
    render(<InboxBlock data={data} sessionId="session-1" />);
    fireEvent.click(screen.getByText(APPROVE_LABEL));
    await waitFor(() => expect(postSpy).toHaveBeenCalled());

    expect(postSpy).toHaveBeenCalledWith("/v1/inbox/ib-1/reply", {
      reply: "approve",
    });
    // M2-T2.1：前端不再向会话发"我已批准"续跑消息（后端负责续跑）
    expect(sendSpy).not.toHaveBeenCalled();
    // U-06-4：刷新由后端 `session:continued` 驱动，前端不再自行全量重拉
    expect(getMessagesSpy).not.toHaveBeenCalled();
  });

  it("点击拒绝 → 不触发续跑消息", async () => {
    const data: InboxBlockData = {
      inboxId: "ib-2",
      type: "approval",
      title: "工具审批: bash",
      content: "",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "批准", reply: "approve", style: "primary" },
        { label: "拒绝", reply: "deny", style: "danger" },
      ],
    };
    render(<InboxBlock data={data} sessionId="session-1" />);
    fireEvent.click(screen.getByText("拒绝"));
    await waitFor(() => expect(postSpy).toHaveBeenCalled());

    expect(postSpy).toHaveBeenCalledWith("/v1/inbox/ib-2/reply", {
      reply: "deny",
    });
    expect(sendSpy).not.toHaveBeenCalled();
    // 2026-12-02（方案 §7-6）：拒绝后提示长期放行入口（只改文案，不加按钮）
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) => toast.message === String(i18n.t("chat.inboxDeniedHint")),
        ),
    ).toBe(true);
  });

  // 2026-12-02（用户裁定「规则完全外迁」）：审批卡只保留「本次批准 / 拒绝」，
  // 不再提供「更多选项」；免审批/会话级/工具级档位统一去设置页管理。
  it("审批卡只渲染批准/拒绝；免审批档不出现，也没有「更多选项」", () => {
    const highRisk = String(i18n.t("chat.inboxReplyAllowToolSessionAll"));
    const allowCommand = String(i18n.t("chat.inboxReplyAllowCommand"));
    const more = String(i18n.t("chat.inboxReplyMoreOptions"));
    const data: InboxBlockData = {
      inboxId: "ib-q2",
      type: "approval",
      title: "工具审批: bash",
      content: "",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "", reply: "approve", style: "primary" },
        { label: "", reply: "allowlist_command", style: "secondary" },
        { label: "", reply: "allowlist_tool_session_all", style: "secondary" },
        { label: "", reply: "deny", style: "danger" },
      ],
    };
    render(<InboxBlock data={data} sessionId="session-q2" />);

    expect(screen.getByText(APPROVE_LABEL)).toBeTruthy();
    expect(
      screen.getByText(String(i18n.t("chat.inboxReplyReject"))),
    ).toBeTruthy();
    expect(screen.queryByText(allowCommand)).toBeNull();
    expect(screen.queryByText(highRisk)).toBeNull();
    expect(screen.queryByText(more)).toBeNull();
  });

  // CS06：未登记的自定义 reply（问题卡 / 授权卡选项）仍必须渲染
  it("未登记的自定义 reply ⇒ 照常渲染（不被简化误伤）", () => {
    const data: InboxBlockData = {
      inboxId: "ib-q3",
      type: "question",
      title: "需要你确认",
      content: "",
      status: "pending",
      priority: "normal",
      actions: [
        { label: "选 A", reply: "custom_a", style: "primary" },
        { label: "选 B", reply: "custom_b", style: "secondary" },
      ],
    };
    render(<InboxBlock data={data} sessionId="session-q3" />);

    expect(screen.getByText("选 A")).toBeTruthy();
    expect(screen.getByText("选 B")).toBeTruthy();
  });

  // P0-1（2026-11-04）：同指纹审批被合并 ⇒ 会话内卡片显示 ×N（后端回填 dedupCount）
  it("dedupCount > 1 ⇒ 卡片显示 ×N；=1 或缺省 ⇒ 不显示", () => {
    const base: InboxBlockData = {
      inboxId: "ib-3",
      type: "approval",
      title: "工具审批: file_write",
      content: "",
      status: "pending",
      priority: "normal",
      actions: [{ label: "批准", reply: "approve", style: "primary" }],
    };

    const merged = render(
      <InboxBlock data={{ ...base, dedupCount: 3 }} sessionId="session-1" />,
    );
    expect(screen.getByText("×3")).toBeInTheDocument();
    merged.unmount();

    const single = render(
      <InboxBlock data={{ ...base, dedupCount: 1 }} sessionId="session-1" />,
    );
    expect(screen.queryByText("×1")).toBeNull();
    single.unmount();
  });
});

describe("InboxBlock 批量审批（P1-1 / B8 逐条勾选）", () => {
  const base: InboxBlockData = {
    inboxId: "ib-a",
    type: "approval",
    title: "工具审批: bash",
    content: "命令: mkdir out",
    status: "pending",
    priority: "normal",
    actions: [
      { label: "批准", reply: "approve", style: "primary" },
      { label: "拒绝", reply: "deny", style: "danger" },
    ],
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("同会话 >1 张待审批 ⇒ 默认展开逐条勾选，批准选中项时带上 ids（B8）", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 3,
        items: [
          { id: "a", title: "工具审批: bash", metadata: { toolName: "bash" } },
          {
            id: "b",
            title: "工具审批: mkdir",
            metadata: { toolName: "bash" },
          },
          {
            id: "c",
            title: "工具审批: rm",
            metadata: { toolName: "bash" },
          },
        ],
      },
      error: undefined,
    } as never);
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { applied: true, resolved: ["a", "b", "c"] },
      error: undefined,
    } as never);

    render(<InboxBlock data={base} sessionId="session-1" />);
    // 默认展开：三条都在清单里，且默认全选
    const panel = await screen.findByText(/批量审批/);
    expect(panel).toBeInTheDocument();
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    expect(boxes.every((box) => box.checked)).toBe(true);

    fireEvent.click(screen.getByText(/批准选中/));
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/approve-all", {
        sessionId: "session-1",
        reply: "approve",
        ids: ["a", "b", "c"],
      }),
    );
  });

  it("取消勾选的条目不会被批准（ids 只含选中项）", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: {
        total: 2,
        items: [
          { id: "a", title: "工具审批: bash", metadata: { toolName: "bash" } },
          {
            id: "b",
            title: "工具审批: rm",
            metadata: { toolName: "bash" },
          },
        ],
      },
      error: undefined,
    } as never);
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { applied: true, resolved: ["a"] },
      error: undefined,
    } as never);

    render(<InboxBlock data={base} sessionId="session-1" />);
    const boxes = (await screen.findAllByRole(
      "checkbox",
    )) as HTMLInputElement[];
    fireEvent.click(boxes[1]);
    fireEvent.click(screen.getByText(/批准选中/));

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith("/v1/inbox/approve-all", {
        sessionId: "session-1",
        reply: "approve",
        ids: ["a"],
      }),
    );
  });

  it("仅 1 张待审批 ⇒ 不显示批量面板", async () => {
    const getSpy = vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: { total: 1 },
      error: undefined,
    } as never);
    vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: {},
      error: undefined,
    } as never);

    render(<InboxBlock data={base} sessionId="session-1" />);
    await waitFor(() => expect(getSpy).toHaveBeenCalled());
    expect(screen.queryByText(/批量审批/)).toBeNull();
  });

  // 真机回归：一键批准 2 张后，未被点击的那张必须随服务端回填切到"已处理"
  it("外部回填 status=replied ⇒ 卡片切到已处理（同级卡片同步）", async () => {
    vi.spyOn(http, "get").mockResolvedValue({
      ok: false,
      data: undefined,
      error: "mock",
    } as never);
    vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: {},
      error: undefined,
    } as never);

    const { rerender, container } = render(
      <InboxBlock data={base} sessionId="session-1" />,
    );
    expect(screen.getByText(APPROVE_LABEL)).toBeInTheDocument();

    rerender(
      <InboxBlock
        data={{ ...base, status: "replied" }}
        sessionId="session-1"
      />,
    );
    await waitFor(() => expect(screen.queryByText(APPROVE_LABEL)).toBeNull());
    expect(screen.getByText(/已处理/)).toBeInTheDocument();
    // A3（2026-12-02）：终态卡折叠成一行（<details> 默认收起），但正文仍在 DOM 中（审计可展开）
    expect(container.querySelector("details")).not.toBeNull();
    expect(container.querySelector("details")!.open).toBe(false);
    expect(container.querySelector("details")!.textContent).toContain(
      "命令: mkdir out",
    );
  });
});
