/**
 * 草稿会话元数据的前端短时持久化（sessionStorage）。
 * 仅缓存活动/冲突会话，用于页面刷新后恢复草稿预览与草稿栏；服务端仍是唯一事实源，
 * 打开文件时会通过 refreshEditSession 校验会话是否仍存在/是否冲突。
 */
import type { OfficeEditSession } from "../types/office";

const STORAGE_KEY = "liri.office.edit-sessions.v1";

function getStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    // @ignore-catch — 浏览器禁用存储时静默降级为不持久化
    return null;
  }
}

function isSessionLike(value: unknown): value is OfficeEditSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.filePath === "string" &&
    typeof record.fileName === "string" &&
    typeof record.draftPath === "string" &&
    typeof record.draftRelativePath === "string" &&
    typeof record.revision === "number" &&
    (record.status === "active" || record.status === "conflict")
  );
}

export function loadPersistedEditSessions(): Record<string, OfficeEditSession> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, OfficeEditSession> = {};
    for (const [fileId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (isSessionLike(value)) out[fileId] = value;
    }
    return out;
  } catch {
    // @ignore-catch — 损坏的持久化数据直接忽略，回退为无草稿状态
    return {};
  }
}

export function savePersistedEditSessions(
  sessions: Record<string, OfficeEditSession>,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const activeEntries = Object.entries(sessions).filter(
      ([, session]) =>
        session.status === "active" || session.status === "conflict",
    );
    if (activeEntries.length === 0) {
      storage.removeItem(STORAGE_KEY);
      return;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(activeEntries)));
  } catch {
    // @ignore-catch — 配额/隐私模式等存储失败不影响主流程
  }
}
