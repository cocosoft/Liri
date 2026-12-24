import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../chat-session-follow', () => ({
  startChatSessionFollow: vi.fn(() => ({
    stop: vi.fn(),
    getCursorSeq: () => 0,
  })),
}));

import { startChatSessionFollow } from '../chat-session-follow';
import { chatCoordinator } from '../chatCoordinator';
import { useChatStore } from '../index';

const startMock = vi.mocked(startChatSessionFollow);

beforeEach(() => {
  startMock.mockClear();
  useChatStore.setState({ messages: [], isStreaming: false });
});

describe('chatCoordinator Follow lifecycle', () => {
  it('空会话也可用显式 sessionId 启动 Follow，清空时停止订阅', async () => {
    await chatCoordinator.loadMessages([], 's-empty');
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's-empty',
      initialCursorSeq: 0,
    });
    const handle = startMock.mock.results[0]?.value as { stop: () => void };
    await chatCoordinator.clearMessages();
    expect(handle.stop).toHaveBeenCalledTimes(1);
  });

  it('并发 loadMessages 只有最后一次创建 Follow，旧代 token 丢弃', async () => {
    const first = chatCoordinator.loadMessages([], 's-1');
    const second = chatCoordinator.loadMessages([], 's-2');
    await Promise.all([first, second]);
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's-2',
    });
  });
});
