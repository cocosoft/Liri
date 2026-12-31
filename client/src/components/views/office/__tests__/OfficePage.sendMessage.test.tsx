// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OfficePage 发送消息前会话创建失败回归：
 * 不得用伪造会话 ID 继续发送，应给出可见错误并保持生成态关闭。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OfficeContextRef } from "../officeContext";

vi.mock("react-router-dom", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

const rootStateMock = vi.hoisted(() => ({
  sessions: {} as Record<string, unknown>,
  enterModule: vi.fn(),
  leaveModule: vi.fn(),
}));
vi.mock("../../../../stores/root-store", () => ({
  useRootStore: Object.assign(
    (selector: (s: typeof rootStateMock) => unknown) => selector(rootStateMock),
    { getState: () => rootStateMock },
  ),
}));

const sendMessageMock = vi.hoisted(() => vi.fn());
const chatMessagesMock = vi.hoisted(() => ({
  current: [] as Array<Record<string, unknown>>,
  error: null as string | null,
}));
vi.mock("../../../../stores/chat", () => {
  const state = () => ({
    sendMessage: sendMessageMock,
    messages: chatMessagesMock.current,
    error: chatMessagesMock.error,
  });
  return {
    useChatStore: Object.assign(() => state(), { getState: state }),
    inferFileType: () => "text",
    SUPPORTED_FILE_ACCEPT: "*",
  };
});

const createSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../stores/sessionStore", () => ({
  useSessionStore: { getState: () => ({ createSession: createSessionMock }) },
}));

const sseMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    reset: () => handlers.clear(),
    on: (event: string, handler: (data: unknown) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (data: unknown) => void) => {
      handlers.get(event)?.delete(handler);
    },
    emit: (event: string, data: unknown) => {
      handlers.get(event)?.forEach((handler) => handler(data));
    },
  };
});
vi.mock("../../../../services/sseService", () => ({
  sseService: { on: sseMock.on, off: sseMock.off },
}));

const getMessagesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/sessionService", () => ({
  sessionService: { getMessages: getMessagesMock },
}));

vi.mock("../../../../services/officeApi", () => ({
  officeApi: {
    listFiles: vi.fn().mockResolvedValue([]),
    uploadDoc: vi.fn().mockResolvedValue({ ok: true }),
    downloadDoc: vi.fn().mockResolvedValue({ ok: true, data: new Blob(["x"]) }),
  },
}));

vi.mock("../../../../services/officeService", () => ({
  officeService: {
    getDocStatus: vi.fn().mockResolvedValue(null),
    getMailStatus: vi.fn().mockResolvedValue(null),
    getCalendarStatus: vi.fn().mockResolvedValue(null),
    getMailInbox: vi.fn().mockResolvedValue(null),
    getCalendarEvents: vi.fn().mockResolvedValue(null),
  },
}));

const editSessionCreateMock = vi.hoisted(() => vi.fn());
const editSessionGetMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeEditSession", () => ({
  officeEditSessionApi: {
    create: editSessionCreateMock,
    get: editSessionGetMock,
  },
}));

vi.mock("../../../../hooks/useOfficeHotkeys", () => ({
  useOfficeHotkeys: () => {},
}));

vi.mock("../../../../hooks/useSessionContextSync", () => ({
  useSessionContextSync: () => ({ scheduleSave: vi.fn() }),
}));

vi.mock("../LeftPanel", () => ({
  LeftPanel: () => <div data-testid="left-panel" />,
}));

vi.mock("../CenterPanel", () => ({
  CenterPanel: () => <div data-testid="center-panel" />,
}));

vi.mock("../OfficeCalendarPage", () => ({
  default: () => <div data-testid="calendar-page" />,
}));

vi.mock("../OfficeChatPanel", () => ({
  OfficeChatPanel: ({
    onSendMessage,
  }: {
    onSendMessage?: (message: string, contextRefs?: OfficeContextRef[]) => void;
  }) => (
    <div>
      <button type="button" onClick={() => onSendMessage?.("生成周报")}>
        发送消息
      </button>
      <button
        type="button"
        onClick={() =>
          onSendMessage?.("解释选区", [
            {
              id: "ctx-业务表.xlsx",
              file: {
                id: "业务表.xlsx",
                name: "业务表.xlsx",
                path: "C:\\docs\\业务表.xlsx",
                ext: "xlsx",
              },
              anchor: {
                kind: "xlsx",
                sheetIndex: 0,
                sheetName: "汇总",
                range: "B2:D8",
                activeCell: "B2",
              },
              source: "current-file",
            },
          ])
        }
      >
        发送带上下文
      </button>
      <button
        type="button"
        onClick={() =>
          onSendMessage?.("更新周报", [
            {
              id: "ctx-周报.docx",
              file: { id: "周报.docx", name: "周报.docx", ext: "docx" },
              source: "current-file",
            },
          ])
        }
      >
        发送当前文件上下文
      </button>
    </div>
  ),
}));

import { officeApi } from "../../../../services/officeApi";
import { useOfficeStore } from "../../../../stores/officeStore";
import OfficePage from "../OfficePage";

const SESSION_KEY = "liri-office-chat-session-id";

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("OfficePage 发送消息前的会话创建", () => {
  beforeEach(() => {
    rootStateMock.sessions = {};
    createSessionMock.mockReset();
    sendMessageMock.mockReset();
    chatMessagesMock.current = [];
    chatMessagesMock.error = null;
    getMessagesMock.mockReset();
    editSessionCreateMock.mockReset();
    editSessionGetMock.mockReset();
    editSessionCreateMock.mockResolvedValue({
      ok: false,
      error: "no session in test",
    });
    sseMock.reset();
    localStorage.removeItem(SESSION_KEY);
    useOfficeStore.setState({
      userCollapsed: false,
      responsiveMode: "normal",
      fileList: [],
      selectedFile: null,
      previewAnchor: null,
      pendingFocusAnchor: null,
      previewZoom: 100,
      editSessions: {},
      chatMessages: [],
      pendingMessage: null,
      generationStatus: { active: false },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("创建会话失败：显示错误消息、不调用 sendMessage、不落伪造会话 ID", async () => {
    createSessionMock.mockRejectedValue(new Error("创建失败 x"));
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(useOfficeStore.getState().chatMessages.length).toBe(1);
    });
    const msg = useOfficeStore.getState().chatMessages[0]!;
    expect(msg.role).toBe("assistant");
    expect(msg.content).toContain("创建办公会话失败");
    expect(msg.content).toContain("创建失败 x");
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(useOfficeStore.getState().generationStatus.active).toBe(false);
    expect(localStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it("创建会话成功：用新会话 ID 发送并持久化会话 ID", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-1" });
    sendMessageMock.mockResolvedValue(undefined);
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledWith("生成周报", "sess-1");
    });
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(SESSION_KEY)).toBe("sess-1");
  });

  it("生成后同名覆盖：自动选中更新文件并清除旧预览缓存", async () => {
    const oldFile = { name: "周报.docx", size: 10, mtime: 1 };
    const newFile = { name: "周报.docx", size: 20, mtime: 2 };
    const listFilesMock = officeApi.listFiles as ReturnType<typeof vi.fn>;
    listFilesMock.mockReset();
    listFilesMock
      .mockResolvedValueOnce([oldFile])
      .mockResolvedValueOnce([newFile]);
    createSessionMock.mockResolvedValue({ id: "sess-2" });
    sendMessageMock.mockResolvedValue(undefined);
    useOfficeStore.setState({
      fileList: [{ ...oldFile, id: oldFile.name }],
      selectedFile: { ...oldFile, id: oldFile.name },
      previewCache: {
        [oldFile.name]: { html: "<p>旧内容</p>", timestamp: 1, mtime: 1 },
      },
      previewState: "success",
    });

    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(useOfficeStore.getState().selectedFile?.mtime).toBe(2);
    });
    const state = useOfficeStore.getState();
    expect(state.selectedFile?.size).toBe(20);
    expect(state.previewState).toBe("loading");
    expect(state.generationStatus).toEqual({
      active: false,
      fileName: oldFile.name,
    });
    expect(oldFile.name in state.previewCache).toBe(false);
  });

  it("携带文件上下文引用时：发送内容包含 office_context 与 user_request 包裹", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-ctx" });
    sendMessageMock.mockResolvedValue(undefined);
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送带上下文" }));

    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    const [outgoing, sessionId] = sendMessageMock.mock.calls[0]!;
    expect(sessionId).toBe("sess-ctx");
    expect(outgoing).toContain("<office_context>");
    expect(outgoing).toContain("- file: 业务表.xlsx");
    expect(outgoing).toContain(
      "  view: sheet=汇总; range=B2:D8; activeCell=B2",
    );
    expect(outgoing).toContain("<user_request>\n解释选区\n</user_request>");
    expect(outgoing).toContain("[[office:文件名#xlsx:工作表!A1:B2]]");
  });

  it("可编辑文件上下文：先创建草稿会话并在模型上下文携带 session/revision；AI 编辑后刷新草稿预览", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-draft" });
    sendMessageMock.mockResolvedValue(undefined);
    const session = {
      id: "sess-1",
      filePath: "/docs/周报.docx",
      fileName: "周报.docx",
      format: "docx" as const,
      draftPath: "/output/.office-drafts/sess-1/周报.docx",
      draftRelativePath: ".office-drafts/sess-1/周报.docx",
      revision: 0,
      status: "active" as const,
      createdAt: 1,
      updatedAt: 1,
      operations: [],
    };
    editSessionCreateMock.mockResolvedValue({ ok: true, session });
    editSessionGetMock.mockResolvedValue({
      ok: true,
      session: {
        ...session,
        revision: 1,
        updatedAt: 2,
        operations: [
          {
            revision: 1,
            origin: "ai" as const,
            op: "set",
            summary: "更新段落",
            timestamp: 2,
            reference: "[[office:周报.docx#docx:paragraph=2]]",
          },
        ],
      },
    });
    useOfficeStore.setState({
      fileList: [
        {
          id: "周报.docx",
          name: "周报.docx",
          path: "/docs/周报.docx",
          size: 10,
          mtime: 1,
        },
      ],
      selectedFile: {
        id: "周报.docx",
        name: "周报.docx",
        path: "/docs/周报.docx",
        size: 10,
        mtime: 1,
      },
      previewState: "success",
      editSessions: {},
    });

    render(<OfficePage />);
    await flushAsync();
    fireEvent.click(
      screen.getByRole("button", { name: "发送当前文件上下文" }),
    );

    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    const [outgoing] = sendMessageMock.mock.calls[0]!;
    expect(outgoing).toContain("  editSessionId: sess-1");
    expect(outgoing).toContain("  revision: 0");
    expect(editSessionCreateMock).toHaveBeenCalledWith("/docs/周报.docx");

    await waitFor(() =>
      expect(useOfficeStore.getState().editSessions["周报.docx"]?.revision).toBe(
        1,
      ),
    );
    expect(editSessionGetMock).toHaveBeenCalledWith("sess-1");
    expect(useOfficeStore.getState().previewState).toBe("loading");
    await waitFor(() =>
      expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
        fileId: "周报.docx",
        target: { kind: "docx", paragraphIndex: 1 },
      }),
    );
  });

  it("生成覆盖当前引用文件：助手消息标记已更新，保留缩放并刷新预览", async () => {
    const oldFile = { name: "周报.docx", size: 10, mtime: 1 };
    const newFile = { name: "周报.docx", size: 20, mtime: 2 };
    const listFilesMock = officeApi.listFiles as ReturnType<typeof vi.fn>;
    listFilesMock.mockReset();
    listFilesMock
      .mockResolvedValueOnce([oldFile])
      .mockResolvedValueOnce([newFile]);
    createSessionMock.mockResolvedValue({ id: "sess-upd" });
    sendMessageMock.mockImplementation(async () => {
      chatMessagesMock.current = [
        {
          id: "a-upd",
          role: "assistant",
          content: "已完成更新",
          timestamp: 99,
          session_id: "sess-upd",
        },
      ];
    });
    useOfficeStore.setState({
      fileList: [{ ...oldFile, id: oldFile.name }],
      selectedFile: { ...oldFile, id: oldFile.name },
      previewZoom: 150,
      previewCache: {
        [oldFile.name]: { html: "<p>旧内容</p>", timestamp: 1, mtime: 1 },
      },
      previewState: "success",
      chatMessages: [],
      pendingFocusAnchor: null,
      previewAnchor: { kind: "docx", page: 2 },
    });

    render(<OfficePage />);
    await flushAsync();
    fireEvent.click(
      screen.getByRole("button", { name: "发送当前文件上下文" }),
    );

    await waitFor(() => {
      expect(useOfficeStore.getState().selectedFile?.mtime).toBe(2);
    });
    const state = useOfficeStore.getState();
    expect(state.previewZoom).toBe(150);
    // 同名覆盖（AI 编辑/保存回同一文件）保留用户当前预览锚点
    expect(state.previewAnchor).toEqual({ kind: "docx", page: 2 });
    expect(oldFile.name in state.previewCache).toBe(false);
    const assistantMsg = state.chatMessages.find((msg) => msg.id === "a-upd");
    expect(assistantMsg?.updatedFiles).toEqual(["周报.docx"]);
  });

  it("AI 编辑（office:edit）结果：助手消息附带可展开改动卡片", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-edit" });
    sendMessageMock.mockImplementation(async () => {
      chatMessagesMock.current = [
        {
          id: "a-edit",
          role: "assistant",
          content: "已按你的要求修改标题",
          timestamp: 120,
          session_id: "sess-edit",
          blocks: [
            {
              id: "b-edit",
              type: "tool_call",
              content: "",
              toolCall: {
                id: "call-edit-1",
                name: "office:edit",
                arguments: { op: "set" },
                status: "completed",
                result: JSON.stringify({
                  success: true,
                  file: "C:\\docs\\周报.docx",
                  filePath: "C:\\docs\\周报.docx",
                  op: "set",
                  saveMode: "overwrite",
                  overwritten: true,
                  changeSummary: {
                    mode: "text",
                    changed: true,
                    summary: "文本级变更：+1 行 / -1 行",
                    additions: ["新标题"],
                    removals: ["旧标题"],
                  },
                  diffRef: "h-1",
                  reference: "[[office:周报.docx#docx:paragraph=1]]",
                }),
              },
            },
          ],
        },
      ];
    });
    render(<OfficePage />);
    await flushAsync();
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(
        useOfficeStore
          .getState()
          .chatMessages.some((msg) => msg.id === "a-edit"),
      ).toBe(true);
    });
    const msg = useOfficeStore
      .getState()
      .chatMessages.find((item) => item.id === "a-edit");
    expect(msg?.editCards).toHaveLength(1);
    expect(msg?.editCards?.[0]).toMatchObject({
      id: "call-edit-1",
      fileName: "周报.docx",
      saveMode: "overwrite",
      overwritten: true,
      changeSummary: {
        mode: "text",
        additions: ["新标题"],
        removals: ["旧标题"],
      },
    });
  });

  it("助手回复正文为空但含待审批交互块时：展示审批信息而非「(文档已生成)」占位", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-inbox" });
    sendMessageMock.mockImplementation(async () => {
      chatMessagesMock.current = [
        {
          id: "a-inbox",
          role: "assistant",
          content: "",
          timestamp: 88,
          session_id: "sess-inbox",
          blocks: [
            {
              id: "b-inbox",
              type: "inbox",
              content: "",
              inboxData: {
                inboxId: "inbox-1",
                type: "approval",
                title: "工具审批: doc_generate",
                content: "等待你的审批",
                status: "pending",
                actions: [],
              },
            },
          ],
        },
      ];
    });
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(useOfficeStore.getState().chatMessages.length).toBe(1);
    });
    const msg = useOfficeStore.getState().chatMessages[0]!;
    expect(msg.role).toBe("assistant");
    expect(msg.content).toContain("工具审批: doc_generate");
    expect(msg.content).toContain("等待你的审批");
    expect(msg.content).not.toContain("文档已生成");
  });

  it("AI 请求失败（chatStore.error 非空且无助手消息）时在办公面板展示可见错误反馈", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-err" });
    sendMessageMock.mockImplementation(async () => {
      chatMessagesMock.error = "模型不可用";
    });
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(useOfficeStore.getState().chatMessages.length).toBe(1);
    });
    const msg = useOfficeStore.getState().chatMessages[0]!;
    expect(msg.role).toBe("assistant");
    expect(msg.content).toContain("AI 请求失败");
    expect(msg.content).toContain("模型不可用");
    expect(useOfficeStore.getState().generationStatus.active).toBe(false);
  });

  it("生成中再次发送：串行排队，待首条完成后才发送第二条", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-queue" });
    let resolveFirst!: () => void;
    sendMessageMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "发送带上下文" }));
    await flushAsync();

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(useOfficeStore.getState().pendingMessage).toBe("解释选区");

    await act(async () => {
      resolveFirst();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(2));
    const [secondOutgoing, secondSessionId] = sendMessageMock.mock.calls[1]!;
    expect(secondSessionId).toBe("sess-queue");
    expect(secondOutgoing).toContain("解释选区");
    await waitFor(() =>
      expect(useOfficeStore.getState().pendingMessage).toBeNull(),
    );
  });

  it("助手响应已由续跑同步追加到办公消息时不重复追加", async () => {
    createSessionMock.mockResolvedValue({ id: "sess-dup" });
    sendMessageMock.mockImplementation(async () => {
      chatMessagesMock.current = [
        {
          id: "a-dup",
          role: "assistant",
          content: "已完成",
          timestamp: 50,
          session_id: "sess-dup",
        },
      ];
    });
    useOfficeStore.setState({
      chatMessages: [
        { id: "a-dup", role: "assistant", content: "已完成", timestamp: 50 },
      ],
    });
    render(<OfficePage />);
    await flushAsync();

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    await flushAsync();

    expect(
      useOfficeStore
        .getState()
        .chatMessages.filter((msg) => msg.id === "a-dup"),
    ).toHaveLength(1);
  });

  it("审批/系统续跑完成：收到 session:continued 后同步新助手消息到办公面板", async () => {
    localStorage.setItem(SESSION_KEY, "sess-cont");
    useOfficeStore.setState({
      chatMessages: [
        {
          id: "wait-approval",
          role: "assistant",
          content: "等待审批",
          timestamp: 100,
        },
      ],
    });
    getMessagesMock.mockResolvedValue([
      {
        id: "wait-approval",
        role: "assistant",
        content: "等待审批",
        timestamp: 100,
        session_id: "sess-cont",
      },
      {
        id: "continued-reply",
        role: "assistant",
        content: "审批已通过，文件已生成",
        timestamp: 200,
        session_id: "sess-cont",
      },
    ]);

    render(<OfficePage />);
    await flushAsync();

    await act(async () => {
      sseMock.emit("session:continued", { id: "sess-cont" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await waitFor(() => {
      expect(
        useOfficeStore
          .getState()
          .chatMessages.some((msg) => msg.id === "continued-reply"),
      ).toBe(true);
    });
    expect(getMessagesMock).toHaveBeenCalledWith("sess-cont");
  });
});
