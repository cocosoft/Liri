import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const postMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn());
vi.mock("./httpClient", () => ({
  http: { post: postMock, get: getMock },
}));

import { officeEditSessionApi } from "./officeEditSession";

describe("officeEditSessionApi 错误解析", () => {
  beforeEach(() => {
    postMock.mockReset();
    getMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("从 httpClient payload.error 还原结构化错误码（REVISION_CONFLICT）", async () => {
    postMock.mockResolvedValue({
      ok: false,
      error: {
        code: 409,
        message: "草稿版本已变化",
        payload: {
          error: { code: "REVISION_CONFLICT", message: "草稿版本已变化" },
        },
      },
    });
    const res = await officeEditSessionApi.applyOperation("sess-1", {
      origin: "user",
      operation: { op: "set" },
      expectedRevision: 0,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("REVISION_CONFLICT");
      expect(res.error).toContain("草稿版本已变化");
    }
  });

  it("commit 支持 mode/filename 另存副本参数透传", async () => {
    postMock.mockResolvedValueOnce({
      ok: true,
      data: {
        success: true,
        commit: {
          sessionId: "sess-1",
          revision: 2,
          filePath: "/output/a-副本.docx",
          mode: "copy",
          savedAsCopy: true,
        },
      },
    });
    const res = await officeEditSessionApi.commit("sess-1", 2, {
      mode: "copy",
      filename: "a-副本.docx",
    });
    expect(res.ok).toBe(true);
    expect(postMock).toHaveBeenCalledWith(
      expect.stringContaining("/edit-sessions/sess-1/commit"),
      {
        expectedRevision: 2,
        mode: "copy",
        filename: "a-副本.docx",
      },
    );
  });

  it("formFields 读取 PDF 表单字段列表", async () => {
    getMock.mockResolvedValueOnce({
      ok: true,
      data: {
        success: true,
        fields: [
          { name: "name", type: "text", value: "张三" },
          { name: "agree", type: "checkbox", value: true },
        ],
      },
    });
    const res = await officeEditSessionApi.formFields("sess-1");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.fields).toHaveLength(2);
      expect(res.fields[0]).toMatchObject({ name: "name", type: "text" });
    }
    expect(getMock).toHaveBeenCalledWith(
      expect.stringContaining("/edit-sessions/sess-1/form-fields"),
    );
  });

  it("create / get / discard 成功解包响应", async () => {
    const session = {
      id: "sess-1",
      filePath: "/docs/a.docx",
      fileName: "a.docx",
      format: "docx",
      draftPath: "/output/.office-drafts/s1/a.docx",
      draftRelativePath: ".office-drafts/s1/a.docx",
      revision: 0,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      operations: [],
    };
    postMock.mockResolvedValueOnce({
      ok: true,
      data: { success: true, session },
    });
    const created = await officeEditSessionApi.create("/docs/a.docx");
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.session.id).toBe("sess-1");

    getMock.mockResolvedValueOnce({
      ok: true,
      data: { success: true, session },
    });
    const loaded = await officeEditSessionApi.get("sess-1");
    expect(loaded.ok).toBe(true);

    postMock.mockResolvedValueOnce({ ok: true, data: { success: true } });
    const discarded = await officeEditSessionApi.discard("sess-1");
    expect(discarded.ok).toBe(true);
  });
});
