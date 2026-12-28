import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { sseService } from "../services/sseService";
import SessionOrganizationPanel from "../components/ChatArea/SessionOrganizationPanel";

const mocks = vi.hoisted(() => ({
  getReadState: vi.fn(),
  getLineage: vi.fn(),
  getSessionStats: vi.fn(),
  getTurnOutline: vi.fn(),
  getMemory: vi.fn(),
  getObservation: vi.fn(),
  getSessionTimeline: vi.fn(),
  listSessionProjections: vi.fn(),
  getSessionProjection: vi.fn(),
  listSessionAttachments: vi.fn(),
  upsertSessionAttachment: vi.fn(),
  findSessionAttachmentOwners: vi.fn(),
  removeSessionAttachment: vi.fn(),
  updateSessionMeta: vi.fn(),
  updateSection: vi.fn(),
  markRead: vi.fn(),
  getSessionTelemetry: vi.fn(),
  searchEvents: vi.fn(),
  searchSessionOccurrences: vi.fn(),
  revertSessionToTurn: vi.fn(),
  createSideChatSession: vi.fn(),
  archive: vi.fn(),
  rename: vi.fn(),
  staleSessionCache: vi.fn(),
  loadSessions: vi.fn(),
  switchSession: vi.fn(),
}));

vi.mock("../services/sessionService", () => ({
  sessionService: {
    getReadState: mocks.getReadState,
    getLineage: mocks.getLineage,
    getSessionStats: mocks.getSessionStats,
    getTurnOutline: mocks.getTurnOutline,
    getMemory: mocks.getMemory,
    getObservation: mocks.getObservation,
    getSessionTimeline: mocks.getSessionTimeline,
    listSessionProjections: mocks.listSessionProjections,
    getSessionProjection: mocks.getSessionProjection,
    listSessionAttachments: mocks.listSessionAttachments,
    upsertSessionAttachment: mocks.upsertSessionAttachment,
    findSessionAttachmentOwners: mocks.findSessionAttachmentOwners,
    removeSessionAttachment: mocks.removeSessionAttachment,
    updateSessionMeta: mocks.updateSessionMeta,
    revertSessionToTurn: mocks.revertSessionToTurn,
    updateSection: mocks.updateSection,
    createSideChatSession: mocks.createSideChatSession,
    archive: mocks.archive,
    rename: mocks.rename,
    getSessionTelemetry: mocks.getSessionTelemetry,
    searchSessionOccurrences: mocks.searchSessionOccurrences,
    searchEvents: mocks.searchEvents,
    markRead: mocks.markRead,
    switch: vi.fn(),
  },
}));
vi.mock("../stores/sessionStore", () => ({
  useSessionStore: {
    getState: () => ({
      sessions: [],
      currentSession: null,
      loadSessions: mocks.loadSessions,
      switchSession: mocks.switchSession,
    }),
  },
}));
vi.mock("../stores/chat", () => ({
  useChatStore: {
    getState: () => ({ messages: [] }),
  },
}));
vi.mock("../stores/chat/chat-history.slice", () => ({
  staleSessionCache: mocks.staleSessionCache,
}));
vi.mock("../stores/chatInspectorStore", () => ({
  useChatInspectorStore: {
    getState: () => ({ setHighlightedRoundId: vi.fn() }),
  },
}));
vi.mock("../utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("../utils/exportMessage", () => ({
  sanitizeFilename: (value: string) => value,
  triggerBlobDownload: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getReadState.mockResolvedValue({
    lastReadSeq: 0,
    lastSeq: 0,
    hasUnread: false,
  });
  mocks.getLineage.mockResolvedValue({
    ancestors: [],
    children: [],
  });
  mocks.getSessionStats.mockResolvedValue({
    turns: 0,
    steps: 0,
    llmRequests: 0,
    toolCalls: 0,
    toolErrorCount: 0,
    llmErrorCount: 0,
    llmAbortedCount: 0,
    llmWallMs: 0,
    toolWallMs: 0,
    totalTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    compactionCount: 0,
    eventCount: 0,
    lastSeq: 0,
  });
  mocks.getTurnOutline.mockResolvedValue({ turns: [] });
  mocks.getMemory.mockResolvedValue({
    sessionId: "s1",
    items: [{ id: "m1", type: "preference", content: "记住用户偏好深色主题" }],
  });
  mocks.getObservation.mockResolvedValue({
    observation: {
      sessionId: "s1",
      generation: 2,
      lastSeq: 10,
      eventCount: 10,
      eventRevision: "2:10:10",
    },
    liveTurnSnapshot: null,
  });
  mocks.listSessionProjections.mockResolvedValue({
    projections: [{ key: "stats", stateVersion: 1 }],
  });
  mocks.getSessionTimeline.mockResolvedValue({
    sessionId: "s1",
    untilSeq: null,
    tailSeq: 12,
    eventCount: 12,
    isHistoricalSlice: false,
    messages: [{ id: "m1", role: "user", content: "你好" }],
  });
  mocks.getSessionProjection.mockResolvedValue({
    key: "stats",
    stateVersion: 1,
    eventRevision: "2:10:10",
    value: { turns: 3 },
  });
  mocks.listSessionAttachments.mockResolvedValue({
    items: [
      {
        type: "file",
        identityKey: "src/main.ts",
        payload: { path: "src/main.ts" },
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    total: 1,
  });
  mocks.removeSessionAttachment.mockResolvedValue({ removed: true });
  mocks.updateSessionMeta.mockResolvedValue(true);
  mocks.upsertSessionAttachment.mockResolvedValue({
    attachment: {
      type: "component",
      identityKey: "card-1",
      payload: { path: "src/card.tsx" },
      createdAt: 3,
      updatedAt: 4,
    },
    created: true,
  });
  mocks.findSessionAttachmentOwners.mockResolvedValue({
    sessionIds: ["s1", "s2"],
  });
  mocks.revertSessionToTurn.mockResolvedValue({ ok: true });
  mocks.loadSessions.mockResolvedValue(undefined);
});

describe("SessionOrganizationPanel 线程附件", () => {
  it("加载并展示线程附件，支持移除", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("线程附件");
    expect(screen.getAllByText(/src\/main\.ts/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId("remove-attachment-file-src/main.ts"));
    await waitFor(() =>
      expect(mocks.removeSessionAttachment).toHaveBeenCalledWith(
        "s1",
        "file",
        "src/main.ts",
      ),
    );
    await waitFor(() =>
      expect(screen.queryAllByText(/src\/main\.ts/)).toHaveLength(0),
    );
  });

  it("Issue #1771 移除附件失败时展示错误提示且不移除项", async () => {
    mocks.removeSessionAttachment.mockRejectedValueOnce(
      new Error("移除附件失败")
    );
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("线程附件");
    fireEvent.click(screen.getByTestId("remove-attachment-file-src/main.ts"));
    await screen.findByText("移除附件失败");
    expect(screen.getAllByText(/src\/main\.ts/).length).toBeGreaterThan(0);
  });

  it("血缘父会话/祖先可点击切换返回", async () => {
    mocks.getLineage.mockResolvedValue({
      parentSessionId: "parent-1",
      seedLength: 3,
      ancestors: [{ id: "anc-1", title: "祖先会话" }],
      children: [],
    });
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText(/父会话：parent-1/);
    fireEvent.click(screen.getByText(/父会话：parent-1/));
    await waitFor(() =>
      expect(mocks.switchSession).toHaveBeenCalledWith("parent-1"),
    );
    fireEvent.click(screen.getByText(/祖先会话/));
    await waitFor(() =>
      expect(mocks.switchSession).toHaveBeenCalledWith("anc-1"),
    );
  });

  it("Issue #1586 侧边对话活动分区：仅展示未归档已用侧会话，按状态排序并可跳转", async () => {
    mocks.getLineage.mockResolvedValue({
      ancestors: [],
      children: [
        {
          id: "side-done",
          title: "已完成侧会话",
          sideChat: true,
          used: true,
          status: "completed",
          updatedAt: "2026-12-28T01:00:00.000Z",
        },
        {
          id: "side-run",
          title: "运行侧会话",
          sideChat: true,
          used: true,
          status: "running",
          updatedAt: "2026-12-28T00:30:00.000Z",
        },
        {
          id: "side-attn",
          title: "待处理侧会话",
          sideChat: true,
          used: true,
          status: "requires_action",
          updatedAt: "2026-12-28T00:20:00.000Z",
        },
        {
          id: "side-unused",
          title: "空白侧会话",
          sideChat: true,
          used: false,
          status: "idle",
        },
        {
          id: "side-archived",
          title: "归档侧会话",
          sideChat: true,
          used: true,
          status: "completed",
          archivedAt: "2026-12-28T00:00:00.000Z",
        },
        { id: "fork-1", title: "普通分支" },
      ],
    });
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByTestId("sidechat-activity-section");
    expect(screen.getByTestId("sidechat-activity-item-side-run")).toBeTruthy();
    expect(screen.getByTestId("sidechat-activity-item-side-attn")).toBeTruthy();
    expect(screen.getByTestId("sidechat-activity-item-side-done")).toBeTruthy();
    expect(screen.queryByTestId("sidechat-activity-item-side-unused")).toBeNull();
    expect(screen.queryByTestId("sidechat-activity-item-side-archived")).toBeNull();
    expect(
      screen.getByTestId("sidechat-activity-status-side-run").textContent
    ).toContain("运行中");
    expect(
      screen.getByTestId("sidechat-activity-status-side-attn").textContent
    ).toContain("等待处理");
    expect(
      screen.getByTestId("sidechat-activity-status-side-done").textContent
    ).toContain("已完成");

    const items = screen.getAllByTestId(/^sidechat-activity-item-/);
    expect(items.map((el) => el.getAttribute("data-testid"))).toEqual([
      "sidechat-activity-item-side-run",
      "sidechat-activity-item-side-attn",
      "sidechat-activity-item-side-done",
    ]);
    // 普通分支仍在血缘区，sidechat 不出现在血缘子列表重复展示
    expect(screen.getByText(/普通分支/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("sidechat-activity-item-side-run"));
    await waitFor(() =>
      expect(mocks.switchSession).toHaveBeenCalledWith("side-run")
    );
  });

  it("Issue #1675 组织面板创建侧会话使用 i18n 默认标题（不硬编码中文）", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/SessionOrganizationPanel.tsx"),
      "utf8"
    );
    expect(src).toContain('t("chat.sidechatDefaultTitle")');
    expect(src).not.toMatch(
      /createSideChatSession\([\s\S]{0,160}"侧边对话"/
    );
  });

  it("Issue #1703 侧边对话活动行支持复制 ID 与归档，运行中禁用归档", async () => {
    mocks.getLineage.mockResolvedValue({
      ancestors: [],
      children: [
        {
          id: "side-done",
          title: "已完成侧会话",
          sideChat: true,
          used: true,
          status: "completed",
        },
        {
          id: "side-run",
          title: "运行侧会话",
          sideChat: true,
          used: true,
          status: "running",
        },
      ],
    });
    mocks.archive.mockResolvedValue({ ok: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByTestId("sidechat-activity-section");

    const runArchive = screen.getByTestId(
      "sidechat-activity-archive-side-run"
    ) as HTMLButtonElement;
    expect(runArchive.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("sidechat-activity-copy-side-done"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("side-done"));

    fireEvent.click(screen.getByTestId("sidechat-activity-archive-side-done"));
    await waitFor(() => expect(mocks.archive).toHaveBeenCalledWith("side-done"));
    await waitFor(() => expect(mocks.loadSessions).toHaveBeenCalled());
  });

  it("Issue #1708 侧边对话活动行支持行内重命名与空标题校验", async () => {
    mocks.getLineage.mockResolvedValue({
      ancestors: [],
      children: [
        {
          id: "side-done",
          title: "旧标题",
          sideChat: true,
          used: true,
          status: "completed",
        },
      ],
    });
    mocks.rename.mockResolvedValue(undefined);
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByTestId("sidechat-activity-section");
    fireEvent.click(screen.getByTestId("sidechat-activity-rename-side-done"));
    const input = screen.getByTestId(
      "sidechat-activity-rename-input-side-done"
    ) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("sidechat-activity-rename-save-side-done"));
    await waitFor(() =>
      expect(
        screen.getByTestId("sidechat-activity-section").textContent
      ).toContain("标题不能为空")
    );
    expect(mocks.rename).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "新标题" } });
    fireEvent.click(screen.getByTestId("sidechat-activity-rename-save-side-done"));
    await waitFor(() =>
      expect(mocks.rename).toHaveBeenCalledWith("side-done", "新标题")
    );
    await waitFor(() => expect(mocks.loadSessions).toHaveBeenCalled());
  });

  it("Issue #1762 侧会话 meta_updated SSE 触发来源 lineage 刷新并更新状态", async () => {
    mocks.getLineage
      .mockResolvedValueOnce({
        ancestors: [],
        children: [
          {
            id: "side-1",
            title: "侧边对话",
            sideChat: true,
            used: true,
            status: "running",
          },
        ],
      })
      .mockResolvedValueOnce({
        ancestors: [],
        children: [
          {
            id: "side-1",
            title: "侧边对话",
            sideChat: true,
            used: true,
            status: "completed",
          },
        ],
      });
    const onSpy = vi.spyOn(sseService, "on");
    try {
      render(<SessionOrganizationPanel sessionId="s1" />);
      await waitFor(() => expect(mocks.getLineage).toHaveBeenCalledTimes(1));
      await screen.findByTestId("sidechat-activity-section");
      expect(
        screen.getByTestId("sidechat-activity-status-side-1").textContent
      ).toContain("运行中");
      const handler = onSpy.mock.calls.find(
        ([event]) => event === "session:meta_updated"
      )?.[1] as ((data: unknown) => void) | undefined;
      expect(handler).toBeTypeOf("function");
      act(() => handler?.({ id: "side-1" }));
      await waitFor(() => expect(mocks.getLineage).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(
          screen.getByTestId("sidechat-activity-status-side-1").textContent
        ).toContain("已完成")
      );
    } finally {
      onSpy.mockRestore();
    }
  });

  it("Issue #1784 搜索命中带 messageId 但不在当前已加载页时提示加载历史", async () => {
    mocks.searchEvents.mockResolvedValueOnce({
      hits: [
        {
          seq: 6,
          type: "user/message",
          snippet: "old hit",
          messageId: "old-message",
        },
      ],
    });
    render(<SessionOrganizationPanel sessionId="s1" />);
    const input = await screen.findByPlaceholderText("搜索消息/工具调用/结果");
    fireEvent.change(input, { target: { value: "old" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const hit = await screen.findByText("old hit");
    fireEvent.click(hit);
    await screen.findByText("目标消息不在当前加载范围，请先向上加载更多历史消息");
  });

  it("Issue #1782 搜索命中无 messageId 且本地无锚点时提示未找到消息", async () => {
    mocks.searchEvents.mockResolvedValueOnce({
      hits: [{ seq: 5, type: "user/message", snippet: "hello hit" }],
    });
    render(<SessionOrganizationPanel sessionId="s1" />);
    const input = await screen.findByPlaceholderText("搜索消息/工具调用/结果");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const hit = await screen.findByText("hello hit");
    fireEvent.click(hit);
    await screen.findByText("未找到对应消息，可能尚未加载到当前页面");
  });

  it("Issue #1795 时间线/记忆/投影加载失败透传后端错误 message", async () => {
    mocks.getSessionTimeline.mockRejectedValueOnce(
      new Error("untilSeq 超出尾部")
    );
    render(<SessionOrganizationPanel sessionId="s1" />);
    const untilInput = await screen.findByPlaceholderText(
      "untilSeq（留空=当前尾部）"
    );
    fireEvent.change(untilInput, { target: { value: "99" } });
    fireEvent.keyDown(untilInput, { key: "Enter" });
    await screen.findByText("untilSeq 超出尾部");

    mocks.getMemory.mockRejectedValueOnce(new Error("记忆服务不可用"));
    const memoryInput = await screen.findByTestId("memory-query-input");
    fireEvent.keyDown(memoryInput, { key: "Enter" });
    await screen.findByText("记忆服务不可用");

    mocks.getSessionProjection.mockRejectedValueOnce(
      new Error("投影 stats 未注册")
    );
    const projectionButton = await screen.findByTestId("projection-stats");
    fireEvent.click(projectionButton);
    await screen.findByText("投影 stats 未注册");
  });

  it("Issue #1778 轮次回退与自动续跑失败透传后端错误 message", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.revertSessionToTurn.mockRejectedValueOnce(
      new Error("会话正在输出中，结束后才能回退")
    );
    mocks.getTurnOutline.mockResolvedValue({
      turns: [{ turnIndex: 1, startSeq: 1, status: "closed" }],
    });
    try {
      render(<SessionOrganizationPanel sessionId="s1" />);
      const revertButton = await screen.findByTestId("revert-turn-1");
      fireEvent.click(revertButton);
      await screen.findByText("会话正在输出中，结束后才能回退");
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it("Issue #1778 自动续跑保存失败透传后端错误 message", async () => {
    mocks.updateSessionMeta.mockRejectedValueOnce(
      new Error("元数据版本冲突")
    );
    render(<SessionOrganizationPanel sessionId="s1" />);
    const select = await screen.findByTestId("auto-resume-select");
    fireEvent.change(select, { target: { value: "ask" } });
    await screen.findByText("元数据版本冲突");
  });

  it("Issue #1774 导出遥测失败时展示错误信息", async () => {
    mocks.getSessionTelemetry.mockRejectedValueOnce(
      new Error("导出遥测失败")
    );
    render(<SessionOrganizationPanel sessionId="s1" />);
    const button = await screen.findByTestId("export-telemetry-button");
    fireEvent.click(button);
    await screen.findByText("导出遥测失败");
  });

  it("Issue #1774 搜索事件失败时展示错误信息", async () => {
    mocks.searchEvents.mockRejectedValueOnce(new Error("搜索事件失败"));
    render(<SessionOrganizationPanel sessionId="s1" />);
    const input = await screen.findByPlaceholderText("搜索消息/工具调用/结果");
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("搜索事件失败");
  });

  it("Issue #1773 标记已读失败时在读状态区展示错误信息", async () => {
    mocks.getReadState.mockResolvedValueOnce({
      lastReadSeq: 0,
      lastSeq: 5,
      hasUnread: true,
    });
    mocks.markRead.mockRejectedValueOnce(new Error("标记已读失败"));
    render(<SessionOrganizationPanel sessionId="s1" />);
    const markButton = await screen.findByRole("button", { name: "标记已读" });
    fireEvent.click(markButton);
    await screen.findByText("标记已读失败");
  });

  it("Issue #1770 保存分区失败时在面板展示错误信息", async () => {
    mocks.updateSection.mockRejectedValueOnce(new Error("分区保存失败"));
    render(<SessionOrganizationPanel sessionId="s1" />);
    const input = await screen.findByPlaceholderText("分区名称（留空清除）");
    fireEvent.change(input, { target: { value: "新分区" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("分区保存失败");
    expect(mocks.updateSection).toHaveBeenCalled();
  });

  it("支持修改自动续跑策略", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("自动续跑");
    fireEvent.change(screen.getByTestId("auto-resume-select"), {
      target: { value: "ask" },
    });
    await waitFor(() =>
      expect(mocks.updateSessionMeta).toHaveBeenCalledWith("s1", {
        autoResumeMode: "ask",
      }),
    );
    expect(mocks.loadSessions).toHaveBeenCalled();
  });

  it("支持加载当前与历史时点回放", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("历史时点");
    fireEvent.click(screen.getByTestId("timeline-load-button"));
    await waitFor(() =>
      expect(mocks.getSessionTimeline).toHaveBeenCalledWith("s1", undefined),
    );
    await screen.findByText(/tailSeq 12/);
    expect(screen.getByText(/你好/)).toBeTruthy();

    mocks.getSessionTimeline.mockResolvedValueOnce({
      sessionId: "s1",
      untilSeq: 42,
      tailSeq: 50,
      eventCount: 42,
      isHistoricalSlice: true,
      messages: [{ id: "m2", role: "assistant", content: "历史时刻回答" }],
    });
    fireEvent.change(screen.getByTestId("timeline-seq-input"), {
      target: { value: "42" },
    });
    fireEvent.click(screen.getByTestId("timeline-load-button"));
    await waitFor(() =>
      expect(mocks.getSessionTimeline).toHaveBeenCalledWith("s1", 42),
    );
    await screen.findByText(/历史切片 是/);
  });

  it("展示会话观测并可按需加载投影详情", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("观测与投影");
    await screen.findByText(/generation 2/);
    expect(screen.getByText(/revision 2:10:10/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("projection-stats"));
    await waitFor(() =>
      expect(mocks.getSessionProjection).toHaveBeenCalledWith("s1", "stats"),
    );
    await screen.findByText(/"turns": 3/);
  });

  it("支持加载全部会话记忆与关键词搜索", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("会话记忆");
    fireEvent.click(screen.getByTestId("memory-load-button"));
    await waitFor(() =>
      expect(mocks.getMemory).toHaveBeenCalledWith("s1", undefined, undefined),
    );
    await screen.findByText("记住用户偏好深色主题");

    mocks.getMemory.mockResolvedValueOnce({
      sessionId: "s1",
      items: [{ id: "m2", type: "fact", content: "项目使用 Bun" }],
    });
    fireEvent.change(screen.getByTestId("memory-query-input"), {
      target: { value: "项目" },
    });
    fireEvent.click(screen.getByTestId("memory-load-button"));
    await waitFor(() =>
      expect(mocks.getMemory).toHaveBeenCalledWith("s1", "项目", 5),
    );
    await screen.findByText("项目使用 Bun");
  });

  it("支持新增附件并查询所属会话", async () => {
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("线程附件");
    fireEvent.click(screen.getByTestId("add-attachment-button"));
    fireEvent.change(screen.getByTestId("attachment-form-type"), {
      target: { value: "component" },
    });
    fireEvent.change(screen.getByTestId("attachment-form-key"), {
      target: { value: "card-1" },
    });
    fireEvent.change(screen.getByTestId("attachment-form-payload"), {
      target: { value: '{"path":"src/card.tsx"}' },
    });
    fireEvent.click(screen.getByTestId("attachment-form-save"));
    await waitFor(() =>
      expect(mocks.upsertSessionAttachment).toHaveBeenCalledWith("s1", {
        type: "component",
        identityKey: "card-1",
        payload: { path: "src/card.tsx" },
      }),
    );
    await screen.findByText(/card-1/);

    fireEvent.click(screen.getByTestId("owners-attachment-file-src/main.ts"));
    await waitFor(() =>
      expect(mocks.findSessionAttachmentOwners).toHaveBeenCalledWith(
        "file",
        "src/main.ts",
      ),
    );
    await screen.findByText(/所属会话：s1, s2/);
  });

  it("轮次 outline 支持回退到此轮之前", async () => {
    mocks.getTurnOutline.mockResolvedValue({
      turns: [
        { turnIndex: 1, startSeq: 1, status: "settled" },
        { turnIndex: 2, startSeq: 5, status: "open" },
      ],
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SessionOrganizationPanel sessionId="s1" />);
    await screen.findByText("最近轮次");
    fireEvent.click(screen.getByTestId("revert-turn-2"));
    await waitFor(() =>
      expect(mocks.revertSessionToTurn).toHaveBeenCalledWith("s1", {
        beforeTurnIndex: 2,
      }),
    );
    expect(mocks.staleSessionCache).toHaveBeenCalledWith("s1");
    expect(mocks.loadSessions).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
