/** 会话回收站条目（v0.5.0：当前内核回收站类型）。 */
export interface TrashSessionEntry {
  trashId: string;
  sessionId: string;
  deletedAt: number;
  title?: string;
  messageCount?: number;
}

/** 回收站恢复结果。 */
export interface RestoreTrashResult {
  ok: boolean;
  sessionId: string;
  reason?: 'not_found' | 'already_exists' | 'invalid';
}
