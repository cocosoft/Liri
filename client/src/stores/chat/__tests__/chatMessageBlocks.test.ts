import { beforeEach, describe, expect, it } from 'vitest';
import { useChatStore } from '@/stores/chat';
import type { Message, MessageBlock } from '@/types';

function baseMessage(): Message {
  return {
    id: 'm1',
    role: 'assistant',
    content: 'assistant',
    timestamp: 1,
    session_id: 's1',
    blocks: [
      { id: 'b1', type: 'text', content: 'one' },
      { id: 'b2', type: 'text', content: 'two' },
    ],
    blocksTotal: 4,
    blocksOffset: 2,
  } as Message;
}

function block(id: string): MessageBlock {
  return { id, type: 'thinking', content: id } as MessageBlock;
}

beforeEach(() => {
  useChatStore.setState({ messages: [baseMessage()] });
});

describe('mergeEarlierMessageBlocks', () => {
  it('按顺序前插更早 blocks、去重并更新 blocksOffset', () => {
    const store = useChatStore.getState();
    store.mergeEarlierMessageBlocks('m1', [block('b0'), block('b1')], 1);
    const message = useChatStore.getState().messages[0]!;
    expect(message.blocks?.map((b) => b.id)).toEqual(['b0', 'b1', 'b2']);
    expect(message.blocksOffset).toBe(1);
    expect(message.blocksTotal).toBe(4);
    expect(message.content).toBe('assistant');
  });

  it('重复调用同一页保持幂等且不会重复 block', () => {
    const store = useChatStore.getState();
    store.mergeEarlierMessageBlocks('m1', [block('b0'), block('b1')], 1);
    store.mergeEarlierMessageBlocks('m1', [block('b0'), block('b1')], 1);
    const message = useChatStore.getState().messages[0]!;
    expect(message.blocks?.map((b) => b.id)).toEqual(['b0', 'b1', 'b2']);
    expect(message.blocksOffset).toBe(1);
  });

  it('未知 messageId 为 no-op（保持 messages 引用不变）', () => {
    const before = useChatStore.getState().messages;
    useChatStore
      .getState()
      .mergeEarlierMessageBlocks('missing', [block('b0')], 0);
    expect(useChatStore.getState().messages).toBe(before);
  });
});
