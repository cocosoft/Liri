import { afterEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("../services/httpClient", () => ({ http: httpMock }));

import { notebookService } from "../services/notebookService";

const note = {
  id: "note-1",
  title: "分页笔记",
  preview: "preview",
  updatedAt: "2026-12-27T03:00:00.000Z",
  path: "C:/notes/note-1.ipynb",
  cellCount: 1,
  editable: true,
  isNote: true,
  format: "notebook" as const,
  scope: "workspace" as const,
  tags: ["工作"],
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("notebookService.listNotesPage (#1391)", () => {
  it("拼接 scope/tag/limit/offset 参数并返回 notebooks/total", async () => {
    httpMock.get.mockResolvedValue({
      ok: true,
      data: { notebooks: [note], total: 7 },
    });
    const page = await notebookService.listNotesPage({
      scope: "workspace",
      tag: "工作",
      limit: 50,
      offset: 2,
    });
    expect(page).toEqual({ notebooks: [note], total: 7 });
    expect(httpMock.get).toHaveBeenCalledTimes(1);
    const url = httpMock.get.mock.calls[0][0] as string;
    expect(url).toContain("/v1/notebooks?");
    expect(url).toContain("scope=workspace");
    expect(url).toContain("tag=%E5%B7%A5%E4%BD%9C");
    expect(url).toContain("limit=50");
    expect(url).toContain("offset=2");
  });

  it("响应缺失 total 时回退到 notebooks.length", async () => {
    httpMock.get.mockResolvedValue({
      ok: true,
      data: { notebooks: [note] },
    });
    const page = await notebookService.listNotesPage({ limit: 50, offset: 0 });
    expect(page).toEqual({ notebooks: [note], total: 1 });
  });

  it("透传 facets 并过滤非字符串元素", async () => {
    httpMock.get.mockResolvedValue({
      ok: true,
      data: {
        notebooks: [note],
        total: 2,
        facets: { tags: ["工作", "个人", 123], folders: ["a", null] },
      },
    });
    const page = await notebookService.listNotesPage({ limit: 50, offset: 0 });
    expect(page.facets).toEqual({
      tags: ["工作", "个人"],
      folders: ["a"],
    });
  });
});
