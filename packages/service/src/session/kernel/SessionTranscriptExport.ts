export interface TranscriptMessageInput {
  id?: string;
  role?: string;
  content?: string;
  timestamp?: number;
  blocks?: Array<Record<string, unknown>>;
  tool_calls?: Array<Record<string, unknown>>;
}

export interface TranscriptExportMeta {
  sessionId: string;
  title?: string;
  exportedAt?: number;
}

export interface TranscriptExportOptions {
  format?: 'md' | 'json';
  /** 默认 true（安全默认） */
  redact?: boolean;
}

export interface TranscriptExportResult {
  content: string;
  contentType: string;
  redactedCount: number;
  messageCount: number;
}

const SECRET_PATTERNS: Array<{
  re: RegExp;
  replacement: string;
}> = [
  { re: /sk-[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED]' },
  {
    re: /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: 'Bearer [REDACTED]',
  },
  {
    re: /(api[_-]?key|password|secret|token)\s*[:=]\s*["']?[^\s"']{4,}/gi,
    replacement: '[REDACTED]',
  },
  { re: /\/\/[^/\s:@]+:[^/\s@]+@/g, replacement: '//[REDACTED]@' },
];

export function redactTranscriptText(text: string): {
  text: string;
  redactedCount: number;
} {
  const result = redactText(text);
  return { text: result.text, redactedCount: result.count };
}

function redactText(text: string): { text: string; count: number } {
  let current = text;
  let count = 0;
  for (const pattern of SECRET_PATTERNS) {
    current = current.replace(pattern.re, () => {
      count += 1;
      return pattern.replacement;
    });
  }
  return { text: current, count };
}

function stringifyToolInput(input: unknown): string {
  if (input === undefined) return '';
  try {
    const raw = JSON.stringify(input);
    return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
  } catch {
    // @ignore-catch — 参数不可序列化时退化为空摘要
    return '';
  }
}

function extractVisibleContent(message: TranscriptMessageInput): {
  text: string;
  redactedCount: number;
} {
  const parts: string[] = [];
  if (Array.isArray(message.blocks)) {
    for (const block of message.blocks) {
      if (!block || typeof block !== 'object') continue;
      const type = typeof block.type === 'string' ? block.type : '';
      if (type === 'thinking' || type === 'redacted_thinking') continue;
      if (type === 'text') {
        const text = block.content ?? block.text;
        if (typeof text === 'string' && text.length > 0) parts.push(text);
      } else if (type === 'tool_use') {
        const name = typeof block.name === 'string' ? block.name : 'tool';
        const args = stringifyToolInput(block.input ?? block.args);
        parts.push(`[tool] ${name}${args ? ` ${args}` : ''}`);
      } else if (type === 'tool_result') {
        const content = block.content ?? block.value;
        if (typeof content === 'string' && content.length > 0) {
          parts.push(content);
        }
      }
    }
  }
  if (parts.length === 0 && typeof message.content === 'string') {
    parts.push(message.content);
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      const name = typeof call.name === 'string' ? call.name : 'tool';
      parts.push(`[tool_call] ${name}`);
    }
  }
  const raw = parts.join('\n').trim();
  if (!raw) return { text: '', redactedCount: 0 };
  const redacted = redactText(raw);
  return { text: redacted.text, redactedCount: redacted.count };
}

/**
 * 2026-12-25：会话转录只读导出（Markdown / JSON，默认脱敏）。
 * 排除 system 角色与 thinking 内部块；不修改输入消息，不写事件事实源。
 */
export function exportSessionTranscript(
  messages: readonly TranscriptMessageInput[],
  meta: TranscriptExportMeta,
  options: TranscriptExportOptions = {}
): TranscriptExportResult {
  const format = options.format ?? 'md';
  const redact = options.redact !== false;
  const exportedAt = meta.exportedAt ?? Date.now();
  const title = meta.title ?? meta.sessionId;
  let redactedCount = 0;
  const exported: Array<{
    id?: string;
    role: string;
    content: string;
    timestamp?: number;
  }> = [];
  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : 'unknown';
    if (role === 'system') continue;
    const extracted = extractVisibleContent(message);
    let text = extracted.text;
    if (!redact && text) {
      // redact=false：重新读取未脱敏原文（extractVisibleContent 已默认脱敏一次）
      const parts: string[] = [];
      if (Array.isArray(message.blocks)) {
        for (const block of message.blocks) {
          if (!block || typeof block !== 'object') continue;
          const type = typeof block.type === 'string' ? block.type : '';
          if (type === 'thinking' || type === 'redacted_thinking') continue;
          if (type === 'text') {
            const raw = block.content ?? block.text;
            if (typeof raw === 'string' && raw.length > 0) parts.push(raw);
          } else if (type === 'tool_use') {
            const name = typeof block.name === 'string' ? block.name : 'tool';
            const args = stringifyToolInput(block.input ?? block.args);
            parts.push(`[tool] ${name}${args ? ` ${args}` : ''}`);
          } else if (type === 'tool_result') {
            const raw = block.content ?? block.value;
            if (typeof raw === 'string' && raw.length > 0) parts.push(raw);
          }
        }
      }
      if (parts.length === 0 && typeof message.content === 'string') {
        parts.push(message.content);
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (!call || typeof call !== 'object') continue;
          const name = typeof call.name === 'string' ? call.name : 'tool';
          parts.push(`[tool_call] ${name}`);
        }
      }
      text = parts.join('\n').trim();
    } else if (redact) {
      redactedCount += extracted.redactedCount;
    }
    if (!text) continue;
    exported.push({
      ...(typeof message.id === 'string' ? { id: message.id } : {}),
      role,
      content: text,
      ...(typeof message.timestamp === 'number'
        ? { timestamp: message.timestamp }
        : {}),
    });
  }

  if (format === 'json') {
    return {
      content: JSON.stringify(
        {
          sessionId: meta.sessionId,
          title,
          exportedAt,
          messageCount: exported.length,
          messages: exported,
        },
        null,
        2
      ),
      contentType: 'application/json; charset=utf-8',
      redactedCount,
      messageCount: exported.length,
    };
  }
  const lines: string[] = [
    `# ${title}`,
    '',
    `- Session ID: ${meta.sessionId}`,
    `- Exported At: ${new Date(exportedAt).toISOString()}`,
    `- Messages: ${exported.length}`,
    '',
    '---',
  ];
  for (const message of exported) {
    lines.push('', `## ${message.role}`, '', message.content);
  }
  lines.push('');
  return {
    content: lines.join('\n'),
    contentType: 'text/markdown; charset=utf-8',
    redactedCount,
    messageCount: exported.length,
  };
}
