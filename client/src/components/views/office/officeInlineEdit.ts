/**
 * 页内所见即所得编辑的统一提交入口（Phase 1B）。
 * 通过 officeApi.editDoc 创建/复用草稿会话并应用结构化操作；成功后写入 store 会话、
 * 失效预览缓存并交由 CenterPanel 按草稿 revision 重渲染，失败返回明确错误不伪造成功。
 */
import { officeApi } from "../../../services/officeApi";
import { useOfficeStore } from "../../../stores/officeStore";
import { focusTargetFromReference } from "./officeEditFocus";

export interface InlineOfficeEditResult {
  ok: boolean;
  error?: string;
  code?: string;
}

export async function applyInlineOfficeEdit(
  file: { id: string; name: string; path?: string },
  operation: Record<string, unknown>,
): Promise<InlineOfficeEditResult> {
  try {
    const result = await officeApi.editDoc(file.path ?? file.name, operation);
    if (!result.ok) {
      if (
        result.code === "FILE_CHANGED" ||
        result.code === "REVISION_CONFLICT"
      ) {
        const store = useOfficeStore.getState();
        const refreshed = await store.refreshEditSession(file.id);
        if (!refreshed && result.code === "FILE_CHANGED") {
          const current = useOfficeStore.getState().editSessions[file.id];
          if (current) {
            useOfficeStore
              .getState()
              .setEditSession({ ...current, status: "conflict" });
          }
        }
      }
      return {
        ok: false,
        error: result.error ?? "页内编辑失败",
        ...(result.code ? { code: result.code } : {}),
      };
    }
    const store = useOfficeStore.getState();
    if (result.session) {
      store.setEditSession(result.session);
      const latest =
        result.session.operations[result.session.operations.length - 1];
      const target = focusTargetFromReference(latest?.reference);
      if (target) {
        useOfficeStore.setState({
          pendingFocusAnchor: { fileId: file.id, target },
        });
      }
    }
    store.invalidatePreviewCache(file.id);
    store.setPreviewState("loading");
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
