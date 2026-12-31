/**
 * 从共享草稿会话的新增操作 reference 解析预览定位目标（AI 编辑后自动滚动）。
 * reference 由后端会话/OfficeEditTool 生成，格式与 AI 回答定位标记一致。
 */
import type { OfficeEditSession, OfficeFocusTarget } from "../../../types/office";
import { splitOfficeMessageSegments } from "./officeContext";

export function focusTargetFromEditSession(
  session: Pick<OfficeEditSession, "operations">,
  previousRevision: number,
): OfficeFocusTarget | null {
  for (let i = session.operations.length - 1; i >= 0; i -= 1) {
    const operation = session.operations[i];
    if (!operation) continue;
    if (operation.revision <= previousRevision) continue;
    if (!operation.reference) continue;
    const segments = splitOfficeMessageSegments(operation.reference);
    const locator = segments.find((segment) => segment.type === "locator");
    if (locator && locator.type === "locator") return locator.target;
  }
  return null;
}
