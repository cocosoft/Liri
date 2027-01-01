import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());
const undoMock = vi.hoisted(() => vi.fn());
const redoMock = vi.hoisted(() => vi.fn());
const commitMock = vi.hoisted(() => vi.fn());
const discardMock = vi.hoisted(() => vi.fn());
const rebaseMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeEditSession", () => ({
  officeEditSessionApi: {
    create: createMock,
    get: getMock,
    applyOperation: applyMock,
    undo: undoMock,
    redo: redoMock,
    commit: commitMock,
    discard: discardMock,
    rebase: rebaseMock,
  },
}));

import { useOfficeStore } from "../../../../stores/officeStore";

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess-1",
    filePath: "/docs/report.docx",
    fileName: "report.docx",
    format: "docx" as const,
    draftPath: "/output/.office-drafts/sess-1/report.docx",
    draftRelativePath: ".office-drafts/sess-1/report.docx",
    revision: 0,
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    operations: [],
    ...overrides,
  };
}

describe("officeStore 编辑草稿会话", () => {
  beforeEach(() => {
    createMock.mockReset();
    getMock.mockReset();
    applyMock.mockReset();
    undoMock.mockReset();
    redoMock.mockReset();
    commitMock.mockReset();
    discardMock.mockReset();
    rebaseMock.mockReset();
    useOfficeStore.setState({
      editSessions: {},
      previewCache: { "report.docx": { html: "<p>x</p>", timestamp: 1 } },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ensureEditSession：创建会话并写入 store；已有活动会话复用不重复创建", async () => {
    createMock.mockResolvedValue({ ok: true, session: session() });
    const first = await useOfficeStore
      .getState()
      .ensureEditSession({ id: "report.docx", name: "report.docx", path: "/docs/report.docx" });
    expect(first?.id).toBe("sess-1");
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(useOfficeStore.getState().editSessions["report.docx"]?.draftRelativePath).toBe(
      ".office-drafts/sess-1/report.docx",
    );
    expect(
      useOfficeStore.getState().previewCache["report.docx"],
    ).toBeUndefined();

    const second = await useOfficeStore
      .getState()
      .ensureEditSession({ id: "report.docx", name: "report.docx" });
    expect(second?.id).toBe("sess-1");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("ensureEditSession：冲突会话不静默新建草稿", async () => {
    useOfficeStore.setState({
      editSessions: {
        "report.docx": session({ status: "conflict" }),
      },
    });
    const result = await useOfficeStore
      .getState()
      .ensureEditSession({
        id: "report.docx",
        name: "report.docx",
        path: "/docs/report.docx",
      });
    expect(result).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
    expect(useOfficeStore.getState().editSessions["report.docx"]?.id).toBe(
      "sess-1",
    );
  });

  it("applyDraftOperation：应用后刷新会话、失效预览并进入 loading；冲突时刷新会话", async () => {
    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 1 }) },
      previewCache: { "report.docx": { html: "<p>x</p>", timestamp: 1 } },
    });
    const operation = { action: "delete_overlay", target_revision: 1 };
    applyMock.mockResolvedValueOnce({
      ok: true,
      result: {
        sessionId: "sess-1",
        revision: 2,
        applied: true,
        reference: "[[office:report.docx#pdf:page=1]]",
      },
    });
    getMock.mockResolvedValueOnce({
      ok: true,
      session: session({ revision: 2, updatedAt: 2 }),
    });
    const ok = await useOfficeStore
      .getState()
      .applyDraftOperation("report.docx", operation);
    expect(ok).toEqual({
      ok: true,
      reference: "[[office:report.docx#pdf:page=1]]",
    });
    expect(applyMock).toHaveBeenCalledWith("sess-1", {
      origin: "user",
      operation,
      expectedRevision: 1,
    });
    expect(useOfficeStore.getState().editSessions["report.docx"]?.revision).toBe(2);
    expect(useOfficeStore.getState().previewCache["report.docx"]).toBeUndefined();
    expect(useOfficeStore.getState().previewState).toBe("loading");

    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 1 }) },
      previewState: "success",
    });
    applyMock.mockResolvedValueOnce({
      ok: false,
      error: "版本冲突",
      code: "REVISION_CONFLICT",
    });
    getMock.mockResolvedValueOnce({
      ok: true,
      session: session({ revision: 2, updatedAt: 2 }),
    });
    const failed = await useOfficeStore
      .getState()
      .applyDraftOperation("report.docx", operation);
    expect(failed).toMatchObject({ ok: false, code: "REVISION_CONFLICT" });
    expect(useOfficeStore.getState().editSessions["report.docx"]?.revision).toBe(2);
  });

  it("rebaseEditSession：替换为重建后的会话并清理旧会话缓存；SESSION_NOT_FOUND 清理", async () => {
    useOfficeStore.setState({
      editSessions: { "report.pdf": session({ id: "sess-old", format: "pdf" }) },
      previewCache: { "report.pdf": { html: "<p>x</p>", timestamp: 1 } },
      previewState: "success",
    });
    rebaseMock.mockResolvedValueOnce({
      ok: true,
      session: session({
        id: "sess-old-1",
        fileName: "report.pdf",
        format: "pdf",
        revision: 0,
        updatedAt: 2,
      }),
    });
    const ok = await useOfficeStore
      .getState()
      .rebaseEditSession("report.pdf");
    expect(ok).toEqual({ ok: true });
    expect(rebaseMock).toHaveBeenCalledWith("sess-old");
    expect(useOfficeStore.getState().editSessions["report.pdf"]?.id).toBe(
      "sess-old-1",
    );
    expect(useOfficeStore.getState().previewCache["report.pdf"]).toBeUndefined();
    expect(useOfficeStore.getState().previewState).toBe("loading");

    rebaseMock.mockResolvedValueOnce({
      ok: false,
      error: "会话不存在",
      code: "SESSION_NOT_FOUND",
    });
    const missing = await useOfficeStore
      .getState()
      .rebaseEditSession("report.pdf");
    expect(missing).toMatchObject({ ok: false });
    expect(
      useOfficeStore.getState().editSessions["report.pdf"],
    ).toBeUndefined();
  });

  it("refreshEditSession：revision 变化时更新并失效缓存；SESSION_NOT_FOUND 清理", async () => {
    useOfficeStore.setState({ editSessions: { "report.docx": session() } });
    getMock.mockResolvedValueOnce({
      ok: true,
      session: session({ revision: 2, updatedAt: 2 }),
    });
    const refreshed = await useOfficeStore
      .getState()
      .refreshEditSession("report.docx");
    expect(refreshed?.revision).toBe(2);
    expect(useOfficeStore.getState().editSessions["report.docx"]?.revision).toBe(
      2,
    );
    expect(
      useOfficeStore.getState().previewCache["report.docx"],
    ).toBeUndefined();

    getMock.mockResolvedValueOnce({
      ok: false,
      error: "编辑会话不存在",
      code: "SESSION_NOT_FOUND",
    });
    const missing = await useOfficeStore
      .getState()
      .refreshEditSession("report.docx");
    expect(missing).toBeNull();
    expect(
      useOfficeStore.getState().editSessions["report.docx"],
    ).toBeUndefined();
  });

  it("refreshEditSession：服务端返回 conflict 时更新状态并失效预览缓存", async () => {
    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 1 }) },
      previewCache: { "report.docx": { html: "<p>x</p>", timestamp: 1 } },
    });
    getMock.mockResolvedValueOnce({
      ok: true,
      session: session({ revision: 1, status: "conflict", updatedAt: 2 }),
    });
    const refreshed = await useOfficeStore
      .getState()
      .refreshEditSession("report.docx");
    expect(refreshed?.status).toBe("conflict");
    expect(useOfficeStore.getState().editSessions["report.docx"]?.status).toBe(
      "conflict",
    );
    expect(
      useOfficeStore.getState().previewCache["report.docx"],
    ).toBeUndefined();
  });

  it("undo / commit / discard：更新或清理会话并失效预览缓存", async () => {
    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 2 }) },
    });
    undoMock.mockResolvedValueOnce({
      ok: true,
      result: { sessionId: "sess-1", revision: 1, applied: false, undone: true },
    });
    const undone = await useOfficeStore.getState().undoEditSession("report.docx");
    expect(undone).toEqual({ ok: true });
    expect(useOfficeStore.getState().editSessions["report.docx"]?.revision).toBe(
      1,
    );

    commitMock.mockResolvedValueOnce({
      ok: true,
      commit: {
        sessionId: "sess-1",
        revision: 1,
        filePath: "/docs/report.docx",
      },
    });
    const committed = await useOfficeStore
      .getState()
      .commitEditSession("report.docx");
    expect(committed).toEqual({ ok: true, filePath: "/docs/report.docx" });
    expect(commitMock).toHaveBeenLastCalledWith("sess-1", 1, undefined);

    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 2 }) },
    });
    commitMock.mockResolvedValueOnce({
      ok: true,
      commit: {
        sessionId: "sess-1",
        revision: 2,
        filePath: "/output/report-副本.docx",
        mode: "copy",
        savedAsCopy: true,
        originalFilePath: "/docs/report.docx",
      },
    });
    const copied = await useOfficeStore
      .getState()
      .commitEditSession("report.docx", { mode: "copy" });
    expect(copied).toEqual({
      ok: true,
      filePath: "/output/report-副本.docx",
    });
    expect(commitMock).toHaveBeenLastCalledWith("sess-1", 2, {
      mode: "copy",
    });
    expect(
      useOfficeStore.getState().editSessions["report.docx"],
    ).toBeUndefined();
    expect(
      useOfficeStore.getState().editSessions["report.docx"],
    ).toBeUndefined();

    useOfficeStore.setState({
      editSessions: { "report.docx": session() },
    });
    discardMock.mockResolvedValueOnce({ ok: true });
    const discarded = await useOfficeStore
      .getState()
      .discardEditSession("report.docx");
    expect(discarded).toEqual({ ok: true });
    expect(
      useOfficeStore.getState().editSessions["report.docx"],
    ).toBeUndefined();
  });

  it("redo：重做后刷新会话 revision 并失效预览缓存", async () => {
    useOfficeStore.setState({
      editSessions: {
        "report.docx": session({
          revision: 1,
          redoStack: [{ revision: 2 }],
        }),
      },
    });
    redoMock.mockResolvedValueOnce({
      ok: true,
      result: { sessionId: "sess-1", revision: 2, applied: true, redone: true },
    });
    getMock.mockResolvedValueOnce({
      ok: true,
      session: session({ revision: 2, redoStack: [] }),
    });
    const res = await useOfficeStore
      .getState()
      .redoEditSession("report.docx");
    expect(res).toEqual({ ok: true });
    expect(redoMock).toHaveBeenCalledWith("sess-1", 1);
    expect(useOfficeStore.getState().editSessions["report.docx"]?.revision).toBe(
      2,
    );
    expect(
      useOfficeStore.getState().previewCache["report.docx"],
    ).toBeUndefined();
  });

  it("commit 遇到 FILE_CHANGED：会话标记 conflict，不清理草稿", async () => {
    useOfficeStore.setState({
      editSessions: { "report.docx": session({ revision: 1 }) },
    });
    commitMock.mockResolvedValueOnce({
      ok: false,
      error: "原文件已被外部程序修改",
      code: "FILE_CHANGED",
    });
    const res = await useOfficeStore
      .getState()
      .commitEditSession("report.docx");
    expect(res.ok).toBe(false);
    expect(useOfficeStore.getState().editSessions["report.docx"]?.status).toBe(
      "conflict",
    );
  });
});
