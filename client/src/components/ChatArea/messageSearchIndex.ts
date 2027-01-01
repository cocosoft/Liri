/**
 * 页内消息搜索预计算索引（Phase P2）：避免每次输入/无关重渲染都重复读取
 * 消息 blocks 并拼接搜索文本；仅在 messages 变化时重建 Map。
 */
export function buildMessageSearchIndex<T extends { id: string }>(
  messages: readonly T[],
  getSearchText: (message: T) => string,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const message of messages) {
    index.set(message.id, getSearchText(message).toLowerCase());
  }
  return index;
}

export function findMatchingMessageIds<T extends { id: string }>(
  messages: readonly T[],
  searchIndex: ReadonlyMap<string, string>,
  query: string,
): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const ids: string[] = [];
  for (const message of messages) {
    const text = searchIndex.get(message.id);
    if (text !== undefined && text.includes(q)) ids.push(message.id);
  }
  return ids;
}
