import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

vi.mock('../MarkdownRenderer', () => ({
  default: ({ content }: { content?: string }) => <div>{content}</div>,
}));

import ChatMessage from '../ChatMessage';
import { useChatStore } from '../../../stores/chat';
import { sessionService } from '../../../services/sessionService';
import type { Message } from '../../../types';

function lazyMessage(remaining: number): Message {
  return {
    id: 'a-lazy',
    role: 'assistant',
    session_id: 'session_lazy',
    timestamp: 1_700_000_000_000,
    content: '正文',
    blocks: [{ id: 'tail-1', type: 'text', text: '正文' }],
    blocksTotal: remaining + 1,
    blocksOffset: remaining,
  } as Message;
}

describe('ChatMessage 过程块懒加载', () => {
  let loadSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cleanup();
    loadSpy = vi.spyOn(sessionService, 'loadMessageBlocks');
    useChatStore.setState({
      messages: [],
      sessionFiles: [],
      isStreaming: false,
    } as never);
  });

  afterEach(() => {
    cleanup();
    loadSpy.mockRestore();
  });

  it('点击加载更早过程后回补 blocks 并持久化到 store', async () => {
    const message = lazyMessage(2);
    useChatStore.setState({
      messages: [message],
      sessionFiles: [],
      isStreaming: false,
    } as never);
    loadSpy.mockResolvedValue({
      blocks: [
        { id: 'early-1', type: 'thinking', content: 'earlier one' },
        { id: 'early-2', type: 'thinking', content: 'earlier two' },
      ],
      offset: 0,
      total: 3,
      hasEarlier: false,
    } as never);

    render(<ChatMessage message={message} />);
    const button = screen.getByRole('button', {
      name: /chat\.loadEarlierBlocks/,
    });
    fireEvent.click(button);

    await waitFor(() =>
      expect(loadSpy).toHaveBeenCalledWith('session_lazy', 'a-lazy', 0, 2),
    );
    await waitFor(() => {
      const updated = useChatStore
        .getState()
        .messages.find((item) => item.id === 'a-lazy');
      expect(updated?.blocks?.map((block) => block.id)).toEqual([
        'early-1',
        'early-2',
        'tail-1',
      ]);
      expect(updated?.blocksOffset).toBe(0);
    });
  });
});
