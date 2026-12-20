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

import { createFileSlice, type FileSlice } from "../chat-file.slice";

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
