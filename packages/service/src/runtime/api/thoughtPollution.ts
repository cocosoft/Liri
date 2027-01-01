/**
 * #2817：历史 think-only 污染读时清洗（后端读路径）。
 *
 * 结构化判据：同一 messageId 存在 assistant/thinking 事件且**没有** assistant/text 事件，
 * 且消息正文/ text 块与 thinking 内容一致 ⇒ 该正文是旧兜底把思考转写落盘的产物，
 * 从 API 输出中剔除（保留原始事件/磁盘数据不动）。
 */
export interface ThoughtPollutionMessage {
  id: string;
  role: string;
  content?: string;
  blocks?: Array<Record<string, unknown>>;
}

export interface ThoughtPollutionEvent {
  type: string;
  data?: Record<string, unknown>;
}

function normalize(s: unknown): string {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripThinkOnlyProjectedText<T extends ThoughtPollutionMessage>(
  messages: readonly T[],
  events: readonly ThoughtPollutionEvent[],
  thinkingByMessageId?: ReadonlyMap<string, string>
): T[] {
  const textEventIds = new Set<string>();
  const thinkingTexts = new Map<string, string>(
    thinkingByMessageId ? [...thinkingByMessageId.entries()] : []
  );
  for (const ev of events) {
    const data = ev.data ?? {};
    const mid = data.messageId;
    if (typeof mid !== 'string' || !mid) continue;
    if (ev.type === 'assistant/text' || ev.type === 'assistant/text-batch') {
      textEventIds.add(mid);
    } else if (ev.type === 'assistant/thinking') {
      const content = typeof data.content === 'string' ? data.content : '';
      if (content)
        thinkingTexts.set(mid, (thinkingTexts.get(mid) ?? '') + content);
    }
  }
  let changed = false;
  const out = messages.map((msg) => {
    if (msg.role !== 'assistant' || textEventIds.has(msg.id)) return msg;
    const think = thinkingTexts.get(msg.id);
    if (!think || !normalize(think)) return msg;
    const normThink = normalize(think);
    let removedBlocks = 0;
    const blocks = (msg.blocks ?? []).filter((b) => {
      if (b.type !== 'text') return true;
      if (normalize(b.content) === normThink) {
        removedBlocks++;
        return false;
      }
      return true;
    });
    const contentPolluted =
      typeof msg.content === 'string' &&
      normalize(msg.content) === normThink &&
      normalize(msg.content).length > 0;
    if (removedBlocks === 0 && !contentPolluted) return msg;
    changed = true;
    return {
      ...msg,
      ...(contentPolluted ? { content: '' } : {}),
      ...(msg.blocks ? { blocks } : {}),
    };
  });
  return changed ? out : (messages as unknown as T[]);
}
