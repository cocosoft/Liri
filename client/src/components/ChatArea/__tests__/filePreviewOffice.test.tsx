/**
 * 文件面板 Office / PDF 预览接入回归（2026-12-21）。
 *
 * 回归点：readFileToPreview 对 docx/xlsx/pptx/pdf 返回 content="" 的客户端直渲预览，
 * FilePreviewContent 的 content 判空守卫曾把这类文件永久挡在骨架屏，永远到不了
 * OfficePreview / PdfPreview 分支。
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { FilePreview } from "../../../types";

vi.mock("../OfficePreview", () => ({
  default: ({ file }: { file: FilePreview }) => (
    <div data-testid="office-preview">{file.name}</div>
  ),
}));

vi.mock("../PdfPreview", () => ({
  default: ({ file }: { file: FilePreview }) => (
    <div data-testid="pdf-preview">{file.name}</div>
  ),
}));

import FilePreviewContent from "../FilePreviewContent";

function makeFile(overrides: Partial<FilePreview>): FilePreview {
  return {
    path: "E:\\output\\demo.bin",
    name: "demo.bin",
    content: "",
    type: "docx",
    ...overrides,
  };
}

describe("FilePreviewContent — Office / PDF 直渲接入", () => {
  it.each(["docx", "xlsx", "pptx"] as const)(
    "%s 空 content 也进入 OfficePreview（不被加载骨架屏拦截）",
    (type) => {
      render(
        <FilePreviewContent
          file={makeFile({ type, name: `demo.${type}` })}
          onClose={() => {}}
        />,
      );
      expect(screen.getByTestId("office-preview")).toHaveTextContent(
        `demo.${type}`,
      );
    },
  );

  it("pdf 空 content 进入 PdfPreview", () => {
    render(
      <FilePreviewContent
        file={makeFile({ type: "pdf", name: "demo.pdf" })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("pdf-preview")).toHaveTextContent("demo.pdf");
  });

  it("普通文本空 content 仍保持加载骨架屏", () => {
    render(
      <FilePreviewContent
        file={makeFile({ type: "text", name: "note.txt", content: "" })}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId("office-preview")).toBeNull();
    expect(screen.queryByTestId("pdf-preview")).toBeNull();
    expect(screen.getByText("加载中...")).toBeInTheDocument();
  });
});
