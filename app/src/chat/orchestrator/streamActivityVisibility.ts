/**
 * 流式 turn 的「用户可见活动」判据（P1，issue #2975）。
 *
 * 背景：工具轮会每 5s 产出 `execution_phase` 仅驱动浮动进度栏；旧的心跳计时把任何
 * chunk 都算作活动，导致这些非对话输出持续复位计时器，长工具轮中永远不补发可见进度。
 * 这里只把真正会出现在用户时间线里的块算作活动（与前端瞬态过滤同一契约）。
 */
import { isTransientStatusType } from '@shared/types';
import { STREAM_CHUNK_DONE } from '@shared/types/chat-stream';

interface StreamActivityLike {
  type?: string;
  content?: unknown;
  statusType?: string;
}

/** 不进入用户对话时间线的块类型（进度栏/水位/终态统计） */
const NON_VISIBLE_TYPES: ReadonlySet<string> = new Set([
  'execution_phase',
  'context_state',
  'usage',
  STREAM_CHUNK_DONE,
]);

/**
 * 本次流式 chunk 是否构成用户可见输出。
 *
 * fail-visible：未知类型默认视为可见（避免静默吞掉未来新增输出）；仅明确内部过渡
 * 状态（`isTransientStatusType`）与浮动进度块判为不可见。
 */
export function isUserVisibleStreamActivity(chunk: unknown): boolean {
  if (typeof chunk === 'string') return chunk.trim().length > 0;
  if (chunk === null || typeof chunk !== 'object') return false;
  const value = chunk as StreamActivityLike;
  const type = value.type;
  if (!type) return false;
  if (NON_VISIBLE_TYPES.has(type)) return false;
  if (type === 'status' && isTransientStatusType(value.statusType)) {
    return false;
  }
  if (
    (type === 'text' || type === 'thinking' || type === 'status') &&
    (typeof value.content !== 'string' || value.content.trim().length === 0)
  ) {
    return false;
  }
  return true;
}
