/**
 * notesDraft — 笔记未保存草稿的本地持久化（Task 3：切页/断线可恢复）
 *
 * 以 noteId（新建笔记用 null）为键写入 localStorage；仅保存标题与正文，
 * 读取时做结构校验，损坏数据按无草稿处理。
 */

export interface NoteDraft {
  title: string;
  content: string;
  savedAt: number;
}

const DRAFT_KEY_PREFIX = "liri-notes-draft:";

export function noteDraftKey(noteId: string | null): string {
  return `${DRAFT_KEY_PREFIX}${noteId ?? "__new__"}`;
}

export function readNoteDraft(noteId: string | null): NoteDraft | null {
  try {
    const raw = localStorage.getItem(noteDraftKey(noteId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NoteDraft>;
    if (
      typeof parsed.title !== "string" ||
      typeof parsed.content !== "string"
    ) {
      return null;
    }
    return {
      title: parsed.title,
      content: parsed.content,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
    };
  } catch {
    // @ignore-catch — 本地存储不可用或数据损坏时按无草稿处理
    return null;
  }
}

export function writeNoteDraft(
  noteId: string | null,
  draft: { title: string; content: string },
): void {
  try {
    const payload: NoteDraft = {
      title: draft.title,
      content: draft.content,
      savedAt: Date.now(),
    };
    localStorage.setItem(noteDraftKey(noteId), JSON.stringify(payload));
  } catch {
    // @ignore-catch — localStorage 配额满/不可用时忽略草稿写入，不阻断编辑
  }
}

export function clearNoteDraft(noteId: string | null): void {
  try {
    localStorage.removeItem(noteDraftKey(noteId));
  } catch {
    // @ignore-catch — localStorage 不可用时无草稿可清理
  }
}

export function draftDiffersFromBaseline(
  draft: NoteDraft | null,
  title: string,
  content: string,
): boolean {
  return draft !== null && (draft.title !== title || draft.content !== content);
}
