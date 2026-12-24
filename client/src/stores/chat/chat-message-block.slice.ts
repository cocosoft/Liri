/**
 * 消息块懒加载状态：把回补的更早过程块合并进 store 中的消息，
 * 避免虚拟列表回收/组件卸载后丢失已加载状态。
 */
import type { Message, MessageBlock } from "@/types";

export function mergeEarlierBlocksIntoMessages(
  messages: Message[],
  messageId: string,
  earlierBlocks: MessageBlock[],
  nextOffset: number,
): Message[] {
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) return messages;
  const message = messages[index]!;
  const existing = Array.isArray(message.blocks) ? message.blocks : [];
  const seen = new Set<string>();
  const merged: MessageBlock[] = [];
  for (const block of [...earlierBlocks, ...existing]) {
    const id = typeof block.id === "string" ? block.id : "";
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    merged.push(block);
  }
  const nextMessages = messages.slice();
  nextMessages[index] = {
    ...message,
    blocks: merged,
    blocksOffset: Math.max(0, Math.floor(nextOffset)),
  };
  return nextMessages;
}
