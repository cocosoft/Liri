import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeApi", () => ({
  officeApi: { editDoc: editDocMock },
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import { applyInlineOfficeEdit } from "../officeInlineEdit";

function baseSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess-1",
    filePath: "/docs/a.docx",
    fileName: "a.docx",
    format: "docx" as const,
    draftPath: "/output/.office-drafts/sess-1/a.docx",
    draftRelativePath: ".office-drafts/sess-1/a.docx",
    revision: 1,
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    operations: [],
    ...overrides,
  };
}

describe("applyInlineOfficeEdit 冲突同步", () => {
  const originalSession = useOfficeStore.getState().editSessions;
  const originalSet = useOfficeStore.getState().setEditSession;
  const originalPending = useOfficeStore.getState().pendingFocusAnchor;

  beforeEach(() => {
    editDocMock.mockReset();
    useOfficeStore.setState({ editSessions: {}, pendingFocusAnchor: null });
  });

  afterEach(() => {
    useOfficeStore.setState({
      editSessions: originalSession,
      setEditSession: originalSet,
      pendingFocusAnchor: originalPending,
    });
    vi.restoreAllMocks();
  });

  it("FILE_CHANGED 失败后刷新会话并透传错误码", async () => {
    const refresh = vi.fn(async (fileId: string) => {
      const current = useOfficeStore.getState().editSessions[fileId];
      if (current) {
        useOfficeStore
          .getState()
          .setEditSession({ ...current, status: "conflict" });
      }
      return useOfficeStore.getState().editSessions[fileId] ?? null;
    });
    useOfficeStore.setState({
      editSessions: { "a.docx": baseSession() },
      refreshEditSession: refresh,
    });
    editDocMock.mockResolvedValue({
      ok: false,
      error: "原文件已被外部修改",
      code: "FILE_CHANGED",
    });
    const res = await applyInlineOfficeEdit(
      { id: "a.docx", name: "a.docx", path: "/docs/a.docx" },
      { op: "set", path: "/body/p[1]", props: { text: "x" } },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe("FILE_CHANGED");
    expect(refresh).toHaveBeenCalledWith("a.docx");
    expect(useOfficeStore.getState().editSessions["a.docx"]?.status).toBe(
      "conflict",
    );
  });

  it("成功后在存在 reference 时写入一次待定位锚点", async () => {
    const session = baseSession({
      revision: 2,
      operations: [
        {
          revision: 1,
          origin: "user",
          op: "set",
          summary: "编辑",
          timestamp: 2,
          reference: "[[office:a.docx#docx:paragraph=3]]",
        },
      ],
    });
    useOfficeStore.setState({
      editSessions: {},
      pendingFocusAnchor: null,
    });
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/a.docx",
      output: "ok",
      session,
    });
    const res = await applyInlineOfficeEdit(
      { id: "a.docx", name: "a.docx", path: "/docs/a.docx" },
      { op: "set", path: "/body/p[3]", props: { text: "x" } },
    );
    expect(res.ok).toBe(true);
    expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
      fileId: "a.docx",
      target: { kind: "docx", paragraphIndex: 2 },
    });
  });

  it("刷新失败时 FILE_CHANGED 局部标记冲突，其他错误不改会话状态", async () => {
    useOfficeStore.setState({
      editSessions: { "a.docx": baseSession() },
      refreshEditSession: vi.fn().mockResolvedValue(null),
    });
    editDocMock.mockResolvedValue({
      ok: false,
      error: "原文件已被删除",
      code: "FILE_CHANGED",
    });
    await applyInlineOfficeEdit(
      { id: "a.docx", name: "a.docx" },
      { op: "set" },
    );
    expect(useOfficeStore.getState().editSessions["a.docx"]?.status).toBe(
      "conflict",
    );

    useOfficeStore.setState({
      editSessions: { "a.docx": baseSession() },
    });
    editDocMock.mockResolvedValue({
      ok: false,
      error: "非法参数",
      code: "INVALID_ARGUMENT",
    });
    const other = await applyInlineOfficeEdit(
      { id: "a.docx", name: "a.docx" },
      { op: "set" },
    );
    expect(other.code).toBe("INVALID_ARGUMENT");
    expect(useOfficeStore.getState().editSessions["a.docx"]?.status).toBe(
      "active",
    );
  });
});
