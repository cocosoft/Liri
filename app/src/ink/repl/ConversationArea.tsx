import {
  TOOL_CALL_FAILED_STATUS,
  TOOL_CALL_UNKNOWN_STATUS,
} from '@openliri/service/execution';
import { summarizeToolResult } from './toolResultPreview';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Box, useInput, Text } from '../../ink';
import { MessageBubble } from './MessageBubble';
import { MarkdownRenderer } from '../../components/ui/markdown';
import type {
  ActiveToolCall,
  DisplayMessage,
  StreamState,
  ToolCallInfo,
} from './types';

const CHARS_PER_LINE = 70;
const BASE_LINES_PER_MSG = 2;

interface ConversationAreaProps {
  messages: DisplayMessage[];
  streamingContent: string;
  isStreaming: boolean;
  streamState: StreamState;
  height: number;
}

function estimateMsgLines(msg: DisplayMessage): number {
  const contentLines = Math.ceil(msg.content.length / CHARS_PER_LINE);
  const toolLines = msg.toolCalls ? msg.toolCalls.length : 0;
  return BASE_LINES_PER_MSG + contentLines + toolLines;
}

export const ConversationArea: React.FC<ConversationAreaProps> = ({
  messages,
  streamingContent,
  isStreaming,
  streamState,
  height,
}) => {
  const [scrollOffset, setScrollOffset] = useState(0);
  const maxVisualLines = Math.max(1, height - 3);

  const { totalLines, lineMap } = useMemo(() => {
    const map: number[] = [];
    let total = 0;
    for (let i = 0; i < messages.length; i++) {
      map.push(total);
      total += estimateMsgLines(messages[i]);
    }
    return { totalLines: total, lineMap: map };
  }, [messages]);

  useEffect(() => {
    setScrollOffset(0);
  }, [messages.length]);

  const handleScrollUp = useCallback(() => {
    setScrollOffset((prev) => {
      const maxOffset = Math.max(0, totalLines - maxVisualLines);
      return Math.min(maxOffset, prev + Math.ceil(maxVisualLines / 2));
    });
  }, [totalLines, maxVisualLines]);

  const handleScrollDown = useCallback(() => {
    setScrollOffset((prev) =>
      Math.max(0, prev - Math.ceil(maxVisualLines / 2))
    );
  }, [maxVisualLines]);

  const handleScrollHome = useCallback(() => {
    const maxOffset = Math.max(0, totalLines - maxVisualLines);
    setScrollOffset(maxOffset);
  }, [totalLines, maxVisualLines]);

  const handleScrollEnd = useCallback(() => {
    setScrollOffset(0);
  }, []);

  useInput((_input, key) => {
    if (key.pageUp) {
      handleScrollUp();
      return;
    }
    if (key.pageDown) {
      handleScrollDown();
      return;
    }
    if (key.ctrl && key.home) {
      handleScrollHome();
      return;
    }
    if (key.ctrl && key.end) {
      handleScrollEnd();
      return;
    }
  });

  const visibleMessages = useMemo(() => {
    if (messages.length === 0) return [];
    let startIdx = messages.length - 1;
    let cumulative = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      cumulative += estimateMsgLines(messages[i]);
      if (cumulative > scrollOffset + maxVisualLines) {
        startIdx = i + 1;
        break;
      }
      if (cumulative >= scrollOffset) {
        startIdx = Math.max(0, i);
      }
    }
    const result: DisplayMessage[] = [];
    for (let i = startIdx; i < messages.length; i++) {
      result.push(messages[i]);
    }
    return result;
  }, [messages, scrollOffset, maxVisualLines]);

  const isScrolledUp = scrollOffset > 0;

  return (
    <Box flexDirection="column" height={height} overflow="hidden">
      {isScrolledUp && (
        <Box paddingX={2}>
          <Text color="gray" dimColor>
            -- 已滚动 ({scrollOffset} 行在上方, PageDown/PageUp 翻页, Ctrl+End
            回到最新) --
          </Text>
        </Box>
      )}
      {visibleMessages.map((msg) => (
        <React.Fragment key={msg.id}>
          <MessageBubble message={msg} />
          {msg.toolCalls && msg.toolCalls.length > 0 && (
            <ToolCallPanel
              activeToolCalls={[]}
              completedToolCalls={msg.toolCalls}
            />
          )}
        </React.Fragment>
      ))}
      {isStreaming && (
        <CompanionSprite
          streamState={streamState}
          hasContent={streamingContent.length > 0}
        />
      )}
      {isStreaming && <StreamingMessage content={streamingContent} />}
      {messages.length === 0 && !isStreaming && (
        <Box paddingX={2} paddingY={1}>
          <MessageBubble
            message={{
              id: 'welcome',
              role: 'system',
              content:
                'Liri REPL (Ink 模式) — 输入消息开始对话，输入 /help 查看命令，输入 exit 退出。',
              timestamp: Date.now(),
            }}
          />
        </Box>
      )}
    </Box>
  );
};

interface StreamingMessageProps {
  content: string;
}

const StreamingMessage: React.FC<StreamingMessageProps> = ({ content }) => {
  return (
    <Box flexDirection="column" marginBottom={1} paddingX={2}>
      <Box flexDirection="row">
        <Text color="green" bold>
          🤖 AI:{' '}
        </Text>
      </Box>
      <Box flexDirection="row" paddingLeft={2}>
        <Box flexDirection="column">
          <MarkdownRenderer content={content} />
        </Box>
        <Text color="green">▊</Text>
      </Box>
    </Box>
  );
};

// 状态字面量的**唯一事实源**（G14 + 状态字面量棘轮）：UI 不得裸写 'failed'/'unknown'

interface ToolCallPanelProps {
  activeToolCalls: ActiveToolCall[];
  completedToolCalls?: ToolCallInfo[];
}

export const ToolCallPanel: React.FC<ToolCallPanelProps> = ({
  activeToolCalls,
  completedToolCalls,
}) => {
  if (
    activeToolCalls.length === 0 &&
    (!completedToolCalls || completedToolCalls.length === 0)
  ) {
    return null;
  }

  return (
    <Box flexDirection="column" marginBottom={1} paddingX={2}>
      {activeToolCalls.map((tc) => (
        <Box key={tc.toolCallId} flexDirection="row">
          <Text color="cyan">🔧 {tc.toolName}</Text>
          <Text color="gray"> [{tc.toolCallId.slice(0, 8)}]</Text>
          <Text color="yellow">
            {' '}
            {tc.status === 'running' ? '执行中...' : '已完成'}
          </Text>
        </Box>
      ))}
      {completedToolCalls?.map((tc) => (
        <CompletedToolCallRow key={tc.id || tc.name} toolCall={tc} />
      ))}
    </Box>
  );
};

/**
 * 已完成工具：状态（成功/失败/未知）+ **单行结果预览**
 *
 * 结果只经流内 `tool_call` 完成块下发（`tool_end`），此前被 REPL 整体丢弃 ⇒
 * 这里把它渲染出来；失败时优先显示 `error`（比空结果更有信息量）。
 */
const CompletedToolCallRow: React.FC<{ toolCall: ToolCallInfo }> = ({
  toolCall,
}) => {
  const failed = toolCall.status === TOOL_CALL_FAILED_STATUS;
  const unknown = toolCall.status === TOOL_CALL_UNKNOWN_STATUS;
  const preview = failed
    ? (toolCall.error ?? '工具执行失败')
    : summarizeToolResult(toolCall.result);

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color="cyan">🔧 {toolCall.name}</Text>
        <Text color="gray"> [{toolCall.id.slice(0, 8)}]</Text>
        {failed ? (
          <Text color="red"> 失败</Text>
        ) : unknown ? (
          <Text color="yellow"> 结果未知</Text>
        ) : (
          <Text color="green"> 已完成</Text>
        )}
      </Box>
      {preview ? (
        <Box paddingLeft={2}>
          <Text dimColor>{preview}</Text>
        </Box>
      ) : null}
    </Box>
  );
};

interface CompanionSpriteProps {
  streamState: StreamState;
  hasContent: boolean;
}

export const CompanionSprite: React.FC<CompanionSpriteProps> = ({
  streamState,
  hasContent,
}) => {
  const [showDone, setShowDone] = useState(false);

  useEffect(() => {
    if (streamState === 'done') {
      setShowDone(true);
      const timer = setTimeout(() => setShowDone(false), 2000);
      return () => clearTimeout(timer);
    }
    if (streamState === 'idle') {
      setShowDone(false);
    }
    return;
  }, [streamState]);

  if (streamState === 'idle' && !showDone) {
    return null;
  }

  if (showDone) {
    return (
      <Box paddingX={2}>
        <Text color="green"> Done</Text>
      </Box>
    );
  }

  if (streamState === 'paused') {
    return (
      <Box paddingX={2}>
        <Text color="yellow"> ⏸ Paused (ESC to resume)</Text>
      </Box>
    );
  }

  if (hasContent) {
    return (
      <Box paddingX={2}>
        <Text color="cyan"> Streaming...</Text>
      </Box>
    );
  }

  return (
    <Box paddingX={2}>
      <Text color="magenta"> Thinking...</Text>
    </Box>
  );
};
