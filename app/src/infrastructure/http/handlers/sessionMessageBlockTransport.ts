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

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    // @ignore-catch — 非 JSON 值视为不相等，保留原始字段
    return false;
  }
}

/** 收敛 tool_call 块中与 toolCall.arguments 完全重复的 args 字段。 */
export function compactToolCallBlockForTransport(block: unknown): unknown {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return block;
  }
  const record = block as Record<string, unknown>;
  if (record.type !== 'tool_call') return block;
  const toolCall = record.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return block;
  }
  const toolCallRecord = toolCall as Record<string, unknown>;
  if (
    !('arguments' in toolCallRecord) ||
    !('args' in record) ||
    !sameJsonValue(record.args, toolCallRecord.arguments)
  ) {
    return block;
  }
  const { args: _args, ...rest } = record;
  return rest;
}

/** issue #2651：首屏优先保留正文/成果/错误块，避免长工具轮裁掉 text 块 */
const PRIORITY_BLOCK_TYPES = new Set(['text', 'deliverable', 'error']);
function isPriorityBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false;
  const record = block as {
    type?: unknown;
    isError?: unknown;
    toolCall?: { isError?: unknown } | null;
  };
  return (
    (typeof record.type === 'string' &&
      PRIORITY_BLOCK_TYPES.has(record.type)) ||
    record.isError === true ||
    record.toolCall?.isError === true
  );
}

function blockByteLength(block: unknown): number {
  try {
    return JSON.stringify(block)?.length ?? 0;
  } catch {
    // @ignore-catch — 单个块无法序列化（如循环引用）时按 0 字节计
    return 0;
  }
}

function truncateMessageBlocks<T extends TransportMessageLike>(message: T): T {
  if (!Array.isArray(message.blocks) || message.blocks.length === 0) {
    return message;
  }
  const blocks = message.blocks;
  const compactedBlocks = blocks.map(compactToolCallBlockForTransport);
  const blocksChanged = compactedBlocks.some(
    (block, index) => block !== blocks[index]
  );
  if (blocks.length <= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT) {
    return blocksChanged ? { ...message, blocks: compactedBlocks } : message;
  }
  const tailSelected: number[] = [];
  let bytes = 0;
  for (let i = compactedBlocks.length - 1; i >= 0; i -= 1) {
    const block = compactedBlocks[i];
    const blockBytes = blockByteLength(block);
    if (
      tailSelected.length > 0 &&
      (tailSelected.length >= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT ||
        bytes + blockBytes > MESSAGE_BLOCKS_TRANSPORT_MAX_BYTES)
    ) {
      break;
    }
    tailSelected.push(i);
    bytes += blockBytes;
  }
  const tailSet = new Set(tailSelected);
  const priorityOutsideTail: number[] = [];
  for (let i = 0; i < compactedBlocks.length; i += 1) {
    if (tailSet.has(i)) continue;
    if (isPriorityBlock(compactedBlocks[i])) priorityOutsideTail.push(i);
  }
  let selectedIndexes = [...tailSelected];
  let priorityDropped = false;
  if (priorityOutsideTail.length > 0) {
    const resultSet = new Set<number>();
    let selectedBytes = 0;
    // 保证至少保留正文块（按尾部优先，最多占满块上限）
    const priorityToKeep = priorityOutsideTail.slice(
      -MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT
    );
    if (priorityToKeep.length < priorityOutsideTail.length) {
      priorityDropped = true;
    }
    for (const index of priorityToKeep) {
      const blockBytes = blockByteLength(compactedBlocks[index]);
      if (
        resultSet.size > 0 &&
        selectedBytes + blockBytes > MESSAGE_BLOCKS_TRANSPORT_MAX_BYTES &&
        resultSet.size >= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT
      ) {
        priorityDropped = true;
        continue;
      }
      resultSet.add(index);
      selectedBytes += blockBytes;
    }
    for (const index of tailSelected) {
      if (resultSet.size >= MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT) break;
      if (resultSet.has(index)) continue;
      const blockBytes = blockByteLength(compactedBlocks[index]);
      if (
        resultSet.size > 0 &&
        selectedBytes + blockBytes > MESSAGE_BLOCKS_TRANSPORT_MAX_BYTES
      ) {
        break;
      }
      resultSet.add(index);
      selectedBytes += blockBytes;
    }
    selectedIndexes = Array.from(resultSet).sort((a, b) => a - b);
  } else {
    selectedIndexes = [...tailSelected].reverse();
  }
  const selected = selectedIndexes.map((index) => compactedBlocks[index]);
  if (selected.length === blocks.length && !blocksChanged) {
    return message;
  }
  const offset =
    selectedIndexes.length > 0 ? Math.min(...selectedIndexes) : blocks.length;
  return {
    ...message,
    blocks: selected,
    ...(selected.length < blocks.length
      ? {
          blocksTotal: blocks.length,
          blocksOffset: offset,
          ...(priorityDropped ? { textBlocksTruncated: true } : {}),
        }
      : {}),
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
