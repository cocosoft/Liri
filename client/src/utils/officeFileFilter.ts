/**
 * 办公模块文件类型筛选（左侧文件列表与文档管理页共用）
 */

import { inferFileType } from "../stores/chat";

export type OfficeFileFilter =
  | "all"
  | "docx"
  | "xlsx"
  | "pptx"
  | "text"
  | "code"
  | "image"
  | "pdf"
  | "other";

export const OFFICE_FILE_FILTERS: ReadonlyArray<{
  key: OfficeFileFilter;
  labelKey: string;
  defaultLabel: string;
}> = [
  { key: "all", labelKey: "office.filterAll", defaultLabel: "全部" },
  { key: "docx", labelKey: "office.filterDocx", defaultLabel: "📄 文档" },
  { key: "xlsx", labelKey: "office.filterXlsx", defaultLabel: "📊 表格" },
  { key: "pptx", labelKey: "office.filterPptx", defaultLabel: "📽️ 演示" },
  { key: "text", labelKey: "office.filterText", defaultLabel: "📝 文本" },
  { key: "code", labelKey: "office.filterCode", defaultLabel: "📜 代码" },
  { key: "image", labelKey: "office.filterImage", defaultLabel: "🖼️ 图片" },
  { key: "pdf", labelKey: "office.filterPdf", defaultLabel: "📕 PDF" },
  { key: "other", labelKey: "office.filterOther", defaultLabel: "📁 其他" },
];

/** 判断文件名是否命中指定类型筛选 */
export function matchesOfficeFileFilter(
  name: string,
  filter: OfficeFileFilter,
): boolean {
  if (filter === "all") return true;
  const type = inferFileType(name);
  switch (filter) {
    case "docx":
    case "xlsx":
    case "pptx":
    case "image":
    case "pdf":
      return type === filter;
    case "text":
      return (
        type === "markdown" ||
        type === "json" ||
        type === "yaml" ||
        type === "text"
      );
    case "code":
      return type === "code" || type === "html";
    case "other":
      return type === "audio" || type === "video" || type === "unsupported";
  }
}
