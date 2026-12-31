import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeEditSession", () => ({
  officeEditSessionApi: {
    create: createMock,
    applyOperation: applyMock,
    get: getMock,
  },
}));

import { officeApi } from "../../../../services/officeApi";

describe("officeApi.editDoc 会话草稿路由", () => {
  beforeEach(() => {
    createMock.mockReset();
    applyMock.mockReset();
    getMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("create → apply（user, expectedRevision）→ get 返回 session", async () => {
    const session = {
      id: "sess-1",
      filePath: "/docs/a.docx",
      fileName: "a.docx",
      format: "docx",
      draftPath: "/output/.office-drafts/sess-1/a.docx",
      draftRelativePath: ".office-drafts/sess-1/a.docx",
      revision: 0,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      operations: [],
    };
    createMock.mockResolvedValue({ ok: true, session });
    applyMock.mockResolvedValue({
      ok: true,
      result: {
        sessionId: "sess-1",
        revision: 1,
        applied: true,
        output: "已在共享草稿应用 set（原文件未修改，待发布）",
      },
    });
    getMock.mockResolvedValue({
      ok: true,
      session: { ...session, revision: 1 },
    });

    const result = await officeApi.editDoc("/docs/a.docx", {
      op: "set",
      path: "/body/p[1]",
      props: { text: "新内容" },
    });
    expect(result.ok).toBe(true);
    expect(result.filePath).toBe("/docs/a.docx");
    expect(result.session?.revision).toBe(1);
    expect(createMock).toHaveBeenCalledWith("/docs/a.docx");
    expect(applyMock).toHaveBeenCalledWith("sess-1", {
      origin: "user",
      operation: { op: "set", path: "/body/p[1]", props: { text: "新内容" } },
      expectedRevision: 0,
    });
    expect(getMock).toHaveBeenCalledWith("sess-1");
  });

  it("create/apply 失败返回明确错误，不伪造成功", async () => {
    createMock.mockResolvedValue({
      ok: false,
      error: "文件不存在",
      code: "INVALID_ARGUMENT",
    });
    const res1 = await officeApi.editDoc("/docs/missing.docx", { op: "set" });
    expect(res1.ok).toBe(false);
    expect(res1.error).toContain("文件不存在");
    expect(res1.code).toBe("INVALID_ARGUMENT");
    expect(applyMock).not.toHaveBeenCalled();

    createMock.mockResolvedValue({
      ok: true,
      session: {
        id: "sess-2",
        filePath: "/docs/a.docx",
        fileName: "a.docx",
        format: "docx",
        draftPath: "/output/.office-drafts/sess-2/a.docx",
        draftRelativePath: ".office-drafts/sess-2/a.docx",
        revision: 2,
        status: "active",
        createdAt: 1,
        updatedAt: 1,
        operations: [],
      },
    });
    applyMock.mockResolvedValue({
      ok: false,
      error: "草稿版本已变化",
      code: "REVISION_CONFLICT",
    });
    const res2 = await officeApi.editDoc("/docs/a.docx", { op: "set" });
    expect(res2.ok).toBe(false);
    expect(res2.error).toContain("草稿版本已变化");
    expect(res2.code).toBe("REVISION_CONFLICT");
    expect(applyMock).toHaveBeenCalledWith("sess-2", {
      origin: "user",
      operation: { op: "set" },
      expectedRevision: 2,
    });
  });
});
