// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 等待态**组件**测试（等待态可见性，2026-09-27）
 *
 * Spec：`.trae/specs/wait-state-visibility.md` §3.2(c) / D5 / D6 / D7。
 * 锁死三件事：
 * 1. 等待期浮动栏**保持渲染**（原实现：流一停即卸载 ⇒ 界面像"答完了"）；
 * 2. `waiting` 文案**迁入浮动栏**，`YieldNoticeBar` 只承担 `unresolved`（需用户介入）；
 * 3. 等待期指示点为**静态**（不脉冲 ⇒ 不谎报"正在输出"）。
 *
 * 文案断言走测试基座的真实 zh 字典（`createTestT`，缺键即抛错）⇒ 字典漏拷会在此暴露。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import StatusFloatBar from "../components/ChatArea/StatusFloatBar";
import YieldNoticeBar from "../components/ChatArea/YieldNoticeBar";
import { useChatStore } from "../stores/chat";

/**
 * 2026-12-02（B4）：`stopSessionStream` 已迁到 `sessionService`（chatService 触及 2000 行上限）。
 * 用模块级 mock 锁住「远程运行点停止 ⇒ 显式调用后端」，不触网。
 */
const stopSessionStreamMock = vi.hoisted(() => vi.fn());

vi.mock("../services/sessionService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/sessionService")>();
  return { ...actual, stopSessionStream: stopSessionStreamMock };
});

describe("StatusFloatBar —— 等待态（2026-09-27）", () => {
  it("空闲且无等待 ⇒ 进入渐隐（opacity-0，2s 后卸载）—— 既有行为不变", () => {
    const { container } = render(<StatusFloatBar />);
    // 注意：挂载后 effect 会置 fadingOut=true ⇒ 先以 opacity-0 渲染 2s 才卸载（N-49 既定语义）
    expect(container.querySelector(".opacity-0")).toBeTruthy();
  });

  it("**等待期不渐隐**（opacity-100，真正可见）—— 本次修复要点", () => {
    const { container } = render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "selfwake",
          unresolved: false,
          remoteStreaming: false,
          seconds: 3,
        }}
      />,
    );
    expect(container.querySelector(".opacity-0")).toBeNull();
    expect(container.querySelector(".opacity-100")).toBeTruthy();
  });

  it("selfwake 带 triggerAt ⇒ 常驻渲染并显示**倒计时**（真实测量值）", () => {
    render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "selfwake",
          unresolved: false,
          remoteStreaming: false,
          triggerAt: Date.now() + 90_000,
          seconds: 12,
        }}
      />,
    );
    expect(screen.getByText(/等待中，预计 \d+ 秒后自动继续/)).toBeTruthy();
  });

  it("selfwake 已过期未触发（overdue）⇒ 如实说明，不再给恒为 0 的倒计时", () => {
    render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "selfwake",
          unresolved: false,
          remoteStreaming: false,
          triggerAt: Date.now() - 120_000,
          overdue: true,
          seconds: 130,
        }}
      />,
    );
    expect(
      screen.getByText(/等待已过期（后端尚未触发），已 130 秒/),
    ).toBeTruthy();
  });

  it("selfwake 无 triggerAt ⇒ 只说已等待秒数（不猜剩余时间）", () => {
    render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "selfwake",
          unresolved: false,
          remoteStreaming: false,
          seconds: 42,
        }}
      />,
    );
    expect(screen.getByText(/等待中（已 42 秒）/)).toBeTruthy();
  });

  it("yield 等待 ⇒ 显示'等待子任务结算中' + 已等待秒数", () => {
    render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "yield",
          unresolved: false,
          remoteStreaming: false,
          seconds: 7,
        }}
      />,
    );
    expect(screen.getByText(/等待子任务结算中（已 7 秒）/)).toBeTruthy();
  });

  it("等待期指示点为**静态蓝点**（无 animate-ping ⇒ 不谎报'正在输出'）", () => {
    const { container } = render(
      <StatusFloatBar
        wait={{
          waiting: true,
          reason: "selfwake",
          unresolved: false,
          remoteStreaming: false,
          seconds: 1,
        }}
      />,
    );
    expect(container.querySelector(".animate-ping")).toBeNull();
    expect(container.querySelector(".bg-sky-500")).toBeTruthy();
  });
});

describe("StatusFloatBar —— 只读接入入口（2026-11-18）", () => {
  it("remoteStreaming + attachable ⇒ 显示「接入」按钮，点击调用 attachSessionStream(sessionId)", () => {
    const attach = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ attachSessionStream: attach });

    render(
      <StatusFloatBar
        sessionId="s1"
        wait={{
          waiting: false,
          unresolved: false,
          remoteStreaming: true,
          attachable: true,
          seconds: 0,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "接入" }));
    expect(attach).toHaveBeenCalledWith("s1");
  });

  it("断连宽限期剩余时间 ⇒ 显示倒计时提示（#2748 建议 2）", () => {
    render(
      <StatusFloatBar
        sessionId="s1"
        wait={{
          waiting: false,
          unresolved: false,
          remoteStreaming: true,
          attachable: true,
          seconds: 0,
          graceRemainingMs: 25000,
        }}
      />,
    );
    expect(screen.getByText(/25 秒内未接入将中止本轮/)).toBeTruthy();
  });

  it("remoteStreaming=false ⇒ 不显示「接入」按钮（不提供无效动作）", () => {
    render(
      <StatusFloatBar
        sessionId="s1"
        wait={{
          waiting: false,
          unresolved: false,
          remoteStreaming: false,
          seconds: 0,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "接入" })).toBeNull();
  });

  /**
   * 2026-12-02（B4）：审批后续跑由服务端内部 `resumeStream()` 启动，不进 attach hub
   * ⇒ `GET /attach` 必 404。此时**不得**显示「接入」，但必须提供「停止」。
   */
  it("remoteStreaming 但 attachable=false ⇒ 无「接入」、有「停止」", () => {
    render(
      <StatusFloatBar
        sessionId="s1"
        wait={{
          waiting: false,
          unresolved: false,
          remoteStreaming: true,
          attachable: false,
          seconds: 0,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "接入" })).toBeNull();
    expect(screen.getByRole("button", { name: "停止 AI 回复" })).toBeTruthy();
  });

  it("远程运行点「停止」⇒ 显式调用后端 stopSessionStream(sessionId)", async () => {
    stopSessionStreamMock.mockResolvedValue({
      sessionId: "s1",
      stopped: true,
    });

    render(
      <StatusFloatBar
        sessionId="s1"
        wait={{
          waiting: false,
          unresolved: false,
          remoteStreaming: true,
          attachable: false,
          seconds: 0,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止 AI 回复" }));
    await waitFor(() =>
      expect(stopSessionStreamMock).toHaveBeenCalledWith("s1"),
    );
  });
});

/**
 * RC-1（2026-12-07）：回合已结束但任务未收尾时，浮动栏必须给出**终态词**，
 * 不能只剩「已完成 x/y」进度计数；取消/跳过必须显式列出。
 */
describe("StatusFloatBar —— 回合结束但任务未收尾（RC-1）", () => {
  const makeTodoMessage = (
    statuses: Array<"completed" | "in_progress" | "pending" | "cancelled">,
  ) => ({
    id: "m-rc1",
    role: "assistant" as const,
    content: "",
    timestamp: Date.now(),
    blocks: [
      {
        id: "b-rc1",
        type: "todo" as const,
        content: "计划",
        taskCard: {
          title: "计划",
          status: "executing" as const,
          tasks: statuses.map((status, idx) => ({
            id: String(idx + 1),
            name: `任务 ${idx + 1}`,
            status,
            dependsOn: [],
          })),
        },
      },
    ],
  });

  afterEach(() => {
    useChatStore.setState({ messages: [] as never });
  });

  it("idle + 未收尾 ⇒ 显示「已结束（x/y，N 项未完成）」且常驻（不渐隐）", () => {
    useChatStore.setState({
      messages: [makeTodoMessage(["completed", "in_progress", "pending"])],
      isStreaming: false,
      isSending: false,
      isUploading: false,
    } as never);

    render(<StatusFloatBar sessionId="s1" />);

    expect(screen.getByText(/已结束（1\/3，2 项未完成）/)).toBeTruthy();
    // 不得再出现以「已完成」开头的整体状态
    expect(screen.queryByText(/已完成 1\/3/)).toBeNull();
    // 未收尾必须常驻（keepVisible 已纳入该入口，不再 2s 渐隐）
    expect(document.querySelector(".opacity-0")).toBeNull();
  });

  it("运行中 ⇒ 计数改为「进度 x/y」，并显式列出取消/跳过数（D9）", () => {
    useChatStore.setState({
      messages: [makeTodoMessage(["completed", "in_progress", "cancelled"])],
      isStreaming: true,
      isSending: false,
      isUploading: false,
    } as never);

    render(<StatusFloatBar sessionId="s1" />);

    expect(screen.getByText(/进度 1\/3/)).toBeTruthy();
    expect(screen.getByText(/取消\/跳过 1/)).toBeTruthy();
  });
});

describe("YieldNoticeBar —— 职责收敛（2026-09-27）", () => {
  it("unresolved=false ⇒ 不渲染（waiting 已迁至浮动栏，避免两处同信息）", () => {
    const { container } = render(<YieldNoticeBar unresolved={false} />);
    expect(container.firstChild).toBeNull();
  });

  it("unresolved=true ⇒ 渲染明确告警（需用户介入）", () => {
    render(<YieldNoticeBar unresolved />);
    expect(screen.getByText(/未能自动恢复/)).toBeTruthy();
  });
});

/**
 * 2026-11-24：浮动栏与工具组头文案一致
 *
 * 现场：流未结束时若有调用在等审批，组头显示「⏳ 等待审批」，
 * 浮动栏却仍显示「AI 正在生成回复 / 实现中」⇒ 两处矛盾。
 *
 * 2026-12-02：判据改为后端 `requires_action`（与侧栏徽标同源），
 * 不再由前端消息是否含审批卡派生。
 */
describe("StatusFloatBar —— 等待审批以后端 requires_action 为准（2026-12-02）", () => {
  const resetChat = () =>
    useChatStore.setState({
      isStreaming: false,
      isSending: false,
      messages: [],
    });

  const waitWith = (
    sessionStatus?: "requires_action" | "running" | "active",
  ) => ({
    waiting: false,
    unresolved: false,
    remoteStreaming: false,
    seconds: 0,
    ...(sessionStatus ? { sessionStatus } : {}),
  });

  it("执行中 + 后端 requires_action ⇒ 文案取「等待审批」，不谎报正在生成", () => {
    resetChat();
    useChatStore.setState({ isStreaming: true });

    render(<StatusFloatBar wait={waitWith("requires_action")} />);
    expect(screen.getByText(/等待审批/)).toBeTruthy();
    expect(screen.queryByText(/正在生成回复/)).toBeNull();
    resetChat();
  });

  it("空闲 + requires_action ⇒ 浮动栏常驻（不因无字节在流而卸载）", () => {
    resetChat();
    const { container } = render(
      <StatusFloatBar wait={waitWith("requires_action")} />,
    );
    expect(container.querySelector(".opacity-0")).toBeNull();
    expect(screen.getByText(/等待审批/)).toBeTruthy();
    resetChat();
  });

  it("前端消息有待批卡、但后端状态非 requires_action ⇒ 不显示等待审批（单一事实源）", () => {
    resetChat();
    useChatStore.setState({
      isStreaming: true,
      messages: [
        {
          id: "a1",
          role: "assistant",
          session_id: "s1",
          timestamp: Date.now(),
          content: "",
          blocks: [
            {
              id: "b1",
              type: "inbox",
              content: "",
              inboxData: {
                inboxId: "box-1",
                type: "approval",
                status: "pending",
              },
            },
          ],
        },
      ] as never,
    });

    render(<StatusFloatBar wait={waitWith("running")} />);
    expect(screen.queryByText(/等待审批/)).toBeNull();
    expect(screen.getByText(/正在生成回复/)).toBeTruthy();
    resetChat();
  });

  it("空闲且无运行/等待态 ⇒ 左侧不显示「正在生成回复」（仅为未收尾入口常驻）", () => {
    resetChat();
    const { container } = render(<StatusFloatBar />);
    // 空闲且无任何常驻理由 ⇒ 渐隐卸载（既有行为）
    expect(container.querySelector(".opacity-0")).toBeTruthy();
    expect(screen.queryByText(/正在生成回复/)).toBeNull();
  });
});
