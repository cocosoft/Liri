/**
 * P0/P1（2026-12-22）：检查点回滚的事件投影墓碑计算。
 *
 * 读路径 `getSessionMessages` 优先由 events 派生，回滚仅替换 `messages.jsonl` 会被事件
 * 重新派生“复活”。这里比较“当前事件派生消息”与“检查点消息集合”，若检查点之后存在
 * 额外派生消息，则返回从检查点边界之后的删除区间（写入 metadata.deletedMessageRanges，
 * 由读路径按 lastEventSeq 过滤）。
 */
export interface SeqMessageLike {
  id?: unknown;
  lastEventSeq?: unknown;
}

export interface RollbackDeletedRange {
  startSeq: number;
  endSeq: number | null;
}

export function computeRollbackDeletedRange(
  derived: readonly SeqMessageLike[],
  checkpointMessages: readonly { id?: unknown }[]
): RollbackDeletedRange | null {
  const checkpointIds = new Set<string>();
  for (const m of checkpointMessages) {
    if (typeof m.id === 'string' && m.id.length > 0) checkpointIds.add(m.id);
  }
  let boundary = 0;
  let minExtra = Number.POSITIVE_INFINITY;
  let maxHidden = 0;
  for (const m of derived) {
    const seq = m.lastEventSeq;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
    const id = typeof m.id === 'string' ? m.id : '';
    if (id && checkpointIds.has(id)) {
      if (seq > boundary) boundary = seq;
    } else {
      if (seq < minExtra) minExtra = seq;
      if (seq > maxHidden) maxHidden = seq;
    }
  }
  if (!Number.isFinite(minExtra)) return null;
  if (boundary > 0) {
    // 只隐藏检查点边界之后的派生消息；若额外消息全在边界内则不生成墓碑
    if (
      !derived.some((m) => {
        const id = typeof m.id === 'string' ? m.id : '';
        return (
          !checkpointIds.has(id) &&
          typeof m.lastEventSeq === 'number' &&
          m.lastEventSeq > boundary
        );
      })
    ) {
      return null;
    }
    // 闭区间上界取当前待隐藏消息的最大 seq，避免 endSeq=null 永久隐藏回滚后的新消息
    return { startSeq: boundary + 1, endSeq: maxHidden };
  }
  return { startSeq: minExtra, endSeq: maxHidden };
}
