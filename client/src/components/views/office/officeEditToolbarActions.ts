/**
 * Office 编辑工具栏动作定义（入口）。
 * 按文件类型聚合各类动作；共享类型与跨家族字段见 officeEditToolbarActionsShared。
 */
import type { ActionDef } from "./officeEditToolbarActionsShared";
import { DOCX_ACTIONS } from "./officeEditToolbarActionsDocx";
import { XLSX_ACTIONS } from "./officeEditToolbarActionsXlsx";
import { PPTX_ACTIONS } from "./officeEditToolbarActionsPptx";
import { PDF_ACTIONS } from "./officeEditToolbarActionsPdf";

export type {
  ActionDef,
  FieldDef,
  FieldType,
  FormContext,
} from "./officeEditToolbarActionsShared";

export function actionsForFile(fileName: string): ActionDef[] {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "docx") return DOCX_ACTIONS;
  if (ext === "xlsx") return XLSX_ACTIONS;
  if (ext === "pptx") return PPTX_ACTIONS;
  if (ext === "pdf") return PDF_ACTIONS;
  return [];
}
