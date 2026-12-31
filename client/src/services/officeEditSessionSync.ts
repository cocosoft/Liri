/**
 * 草稿会话跨标签页同步信号（localStorage + storage 事件）。
 * 仅广播"会话元数据变化信号"，其它标签页收到后直接更新本地 store 并校验/刷新；
 * 本地广播写入本身不会触发本标签页 storage 事件，避免回声循环。
 */
import type { OfficeEditSession } from "../types/office";

export const OFFICE_EDIT_SESSION_SIGNAL_KEY =
  "liri.office.edit-session-signal.v1";
const SIGNAL_KEY = OFFICE_EDIT_SESSION_SIGNAL_KEY;

export type OfficeEditSessionSyncEvent =
  | {
      type: "upsert";
      fileId: string;
      session: OfficeEditSession;
    }
  | { type: "remove"; fileId: string; sessionId?: string };

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    // @ignore-catch — 存储不可用时静默降级
    return null;
  }
}

export function broadcastOfficeEditSessionSync(
  event: OfficeEditSessionSyncEvent,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(
      SIGNAL_KEY,
      JSON.stringify({ ...event, nonce: `${Date.now()}:${Math.random()}` }),
    );
  } catch {
    // @ignore-catch — 配额/隐私模式等失败不影响主流程
  }
}

export function subscribeOfficeEditSessionSync(
  handler: (event: OfficeEditSessionSyncEvent) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (rawEvent: StorageEvent) => {
    if (rawEvent.key !== SIGNAL_KEY || !rawEvent.newValue) return;
    try {
      const parsed = JSON.parse(rawEvent.newValue) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const record = parsed as Record<string, unknown>;
      if (record.type === "upsert") {
        const session = record.session as OfficeEditSession | undefined;
        if (
          !session ||
          typeof session.id !== "string" ||
          typeof session.fileName !== "string" ||
          typeof session.revision !== "number"
        ) {
          return;
        }
        handler({
          type: "upsert",
          fileId:
            typeof record.fileId === "string"
              ? record.fileId
              : session.fileName,
          session,
        });
        return;
      }
      if (record.type === "remove" && typeof record.fileId === "string") {
        handler({
          type: "remove",
          fileId: record.fileId,
          ...(typeof record.sessionId === "string"
            ? { sessionId: record.sessionId }
            : {}),
        });
      }
    } catch {
      // @ignore-catch — 非法信号直接忽略
    }
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}
