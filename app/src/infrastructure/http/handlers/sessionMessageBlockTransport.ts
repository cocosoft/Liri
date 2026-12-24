/**
 * 会话消息块的传输层体积收敛。
 *
 * 事件派生的单条 assistant 消息可能聚合上百个 thinking/tool_call 块（长程工具轮），
 * 直接把整条消息塞进首屏响应会出现 800KB+ 单页。这里只保留消息尾部一段块，
 * 并附带 blocksOffset/blocksTotal 供客户端按需通过消息块端点回补更早过程块；
 * 完整事件/历史仍保存在事件日志中，不丢失事实源。
 */
export const MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT = 32;
export const MESSAGE_BLOCKS_TRANSPORT_MAX_BYTES = 48 * 1024;

interface TransportMessageLike {
  blocks?: unknown;
  blocksTotal?: number;
  blocksOffset?: number;
}

function truncateMessageBlocks<T extends TransportMessageLike>(message: T): T {
  if (!Array.isArray(message.blocks) || message.blocks.length === 0) {
    return message;
  }
  const blocks = message.blocks;
  if (blocks.length <= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT) {
    return message;
  }
  const selected: unknown[] = [];
  let bytes = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    let blockBytes = 0;
    try {
      blockBytes = JSON.stringify(block)?.length ?? 0;
    } catch {
      // @ignore-catch — 单个块无法序列化（如循环引用）时按 0 字节计，不中断分页切片
      blockBytes = 0;
    }
    if (
      selected.length > 0 &&
      (selected.length >= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT ||
        bytes + blockBytes > MESSAGE_BLOCKS_TRANSPORT_MAX_BYTES)
    ) {
      break;
    }
    selected.unshift(block);
    bytes += blockBytes;
  }
  if (selected.length === blocks.length) {
    return message;
  }
  return {
    ...message,
    blocks: selected,
    blocksTotal: blocks.length,
    blocksOffset: blocks.length - selected.length,
  };
}

export function truncateMessageBlocksForTransport<
  T extends TransportMessageLike,
>(message: T): T {
  return truncateMessageBlocks(message);
}

export function truncateMessagesPayloadForTransport(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    return payload.map((message) =>
      message && typeof message === 'object'
        ? truncateMessageBlocks(message as TransportMessageLike)
        : message
    );
  }
  if (payload && typeof payload === 'object') {
    const wrapped = payload as { messages?: unknown };
    if (Array.isArray(wrapped.messages)) {
      return {
        ...payload,
        messages: wrapped.messages.map((message) =>
          message && typeof message === 'object'
            ? truncateMessageBlocks(message as TransportMessageLike)
            : message
        ),
      };
    }
  }
  return payload;
}
