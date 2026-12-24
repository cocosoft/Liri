import { describe, expect, test } from 'bun:test';
import {
  MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT,
  truncateMessageBlocksForTransport,
  truncateMessagesPayloadForTransport,
} from '../../src/infrastructure/http/handlers/sessionMessageBlockTransport';

function makeBlocks(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `blk_${i}`,
    type: 'thinking',
    content: `block-${i}`,
  }));
}

describe('会话消息块传输层收敛', () => {
  test('小消息原样返回，不改变对象引用', () => {
    const message = { id: 'm1', blocks: makeBlocks(3) };
    expect(truncateMessageBlocksForTransport(message)).toBe(message);
  });

  test('超出块上限时只保留尾部窗口并给出 offset/total', () => {
    const blocks = makeBlocks(100);
    const message = { id: 'm1', blocks };
    const truncated = truncateMessageBlocksForTransport(message) as {
      id: string;
      blocks: Array<{ id: string }>;
      blocksTotal?: number;
      blocksOffset?: number;
    };
    expect(truncated).not.toBe(message);
    expect(truncated.blocks.length).toBeLessThanOrEqual(
      MESSAGE_BLOCKS_TRANSPORT_MAX_COUNT,
    );
    expect(truncated.blocksTotal).toBe(100);
    expect(truncated.blocksOffset).toBe(100 - truncated.blocks.length);
    expect(truncated.blocks[0]?.id).toBe(`blk_${truncated.blocksOffset}`);
    expect(truncated.blocks.at(-1)?.id).toBe('blk_99');
    // 原消息与共享 blocks 数组不得被修改
    expect(blocks.length).toBe(100);
    expect(message).not.toHaveProperty('blocksOffset');
  });

  test('支持数组与 { messages } 包装两种输入形态', () => {
    const payload = {
      messages: [{ id: 'a', blocks: makeBlocks(40) }],
      hasMore: true,
    };
    const truncated = truncateMessagesPayloadForTransport(payload) as {
      messages: Array<{ blocksOffset?: number }>;
      hasMore: boolean;
    };
    expect(truncated.hasMore).toBe(true);
    expect(truncated.messages[0]?.blocksOffset).toBeGreaterThan(0);
  });
});
