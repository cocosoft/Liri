/**
 * readFileToPreview — Office / PDF 走客户端直渲（2026-12-21）。
 *
 * 回归点：docx/xlsx/pptx/pdf 不再调用后端文本转换接口（/api/file/preview），
 * 统一返回 content="" 的 FilePreview，由 OfficePreview / PdfPreview 自行取二进制渲染。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

const getMock = vi.fn();

vi.mock("@/services/httpClient", () => ({
  httpLegacy: { get: (...args: unknown[]) => getMock(...args) },
  http: { get: (...args: unknown[]) => getMock(...args) },
  unwrapOrThrow: (res: unknown) => res,
}));

vi.mock("@/services/filePathResolver", () => ({
  resolveFilePath: async (filePath: string) => filePath,
}));

import {
  buildFilePreview,
  createFileSlice,
  type FileSlice,
} from "../chat-file.slice";

const useTestStore = create<FileSlice>()((...args) => createFileSlice(...args));

describe("readFileToPreview — Office/PDF 客户端直渲", () => {
  beforeEach(() => {
    getMock.mockClear();
    useTestStore.setState({
      previewFile: null,
      sessionFiles: [],
      pendingPreview: undefined,
    });
  });

  it.each([
    ["docx", "E:\\output\\report.docx"],
    ["xlsx", "E:\\output\\sheet.xlsx"],
    ["pptx", "E:\\output\\deck.pptx"],
    ["pdf", "E:\\output\\manual.pdf"],
  ] as const)(
    "%s 不请求后端转换接口，直接提交客户端渲染预览",
    async (expectedType, path) => {
      await useTestStore.getState().readFileToPreview(path);

      expect(getMock).not.toHaveBeenCalled();
      expect(useTestStore.getState().previewFile).toMatchObject({
        path,
        type: expectedType,
        content: "",
      });
      expect(useTestStore.getState().pendingPreview).toBeUndefined();
    },
  );
});

describe("buildFilePreview — 办公模块复用 chat 文件面板加载链", () => {
  beforeEach(() => {
    getMock.mockClear();
  });

  it("文本类文件走 /api/file/read 并保留类型/语言", async () => {
    getMock.mockResolvedValue({
      content: "# hello",
      type: "markdown",
      language: "markdown",
      size: 7,
    });
    const preview = await buildFilePreview("E:\\output\\note.md");
    expect(getMock).toHaveBeenCalledWith("/api/file/read", {
      params: { path: "E:\\output\\note.md" },
    });
    expect(preview).toMatchObject({
      name: "note.md",
      type: "markdown",
      content: "# hello",
      language: "markdown",
      size: 7,
    });
  });

  it("图片返回静态访问 URL，不调用文本读取接口", async () => {
    const preview = await buildFilePreview("E:\\output\\pic.png");
    expect(getMock).not.toHaveBeenCalled();
    expect(preview.type).toBe("image");
    expect(preview.content).toContain("/api/file/html/");
  });

  it("不支持的类型不调用后端接口", async () => {
    const preview = await buildFilePreview("E:\\output\\archive.zip");
    expect(getMock).not.toHaveBeenCalled();
    expect(preview.type).toBe("unsupported");
  });

  it("未知扩展名尝试按文本兜底读取，疑似二进制内容判为不支持", async () => {
    getMock.mockResolvedValueOnce({
      content: "print('hi')",
      type: "text",
      size: 10,
    });
    const textPreview = await buildFilePreview("E:\\output\\script.xyz");
    expect(textPreview).toMatchObject({
      type: "text",
      content: "print('hi')",
    });

    getMock.mockResolvedValueOnce({
      content: "PK\u0003\u0004binary",
      type: "text",
      size: 10,
    });
    const binPreview = await buildFilePreview("E:\\output\\blob.xyz");
    expect(binPreview.type).toBe("unsupported");
  });

  it("扩展名覆盖各类代码文件，无扩展名常见文件按名称识别", async () => {
    const { inferFileType } = await import("../chat-file.slice");
    expect(inferFileType("a.vue")).toBe("code");
    expect(inferFileType("a.lua")).toBe("code");
    expect(inferFileType("a.tsv")).toBe("text");
    expect(inferFileType("Dockerfile")).toBe("code");
    expect(inferFileType("Makefile")).toBe("code");
    expect(inferFileType("README")).toBe("markdown");
  });
});
