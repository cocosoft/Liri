import { describe, expect, it } from 'bun:test';
import { exportSessionTranscript } from '../../../packages/service/src/session/kernel/SessionTranscriptExport';

const meta = {
  sessionId: 's-export',
  title: '导出测试',
  exportedAt: 1700000000000,
};
const messages = [
  { id: 'sys', role: 'system', content: 'internal system prompt' },
  {
    id: 'u1',
    role: 'user',
    content: 'key sk-secret123456789 please',
  },
  {
    id: 'a1',
    role: 'assistant',
    content: '',
    blocks: [
      { type: 'thinking', content: 'hidden thinking' },
      { type: 'text', content: 'auth Bearer abc.defghi' },
      { type: 'tool_use', name: 'read_file', input: { path: 'a.txt' } },
    ],
  },
  { id: 't1', role: 'tool', content: 'password=123456' },
  {
    id: 't2',
    role: 'tool',
    content: 'postgres://user:pass@db.example.com/app',
  },
];

describe('服务端会话转录导出', () => {
  it('Markdown 默认脱敏、排除 system/thinking 并保留工具摘要', () => {
    const result = exportSessionTranscript(messages, meta, { format: 'md' });
    expect(result.contentType).toContain('text/markdown');
    expect(result.content).toContain('# 导出测试');
    expect(result.content).toContain('s-export');
    expect(result.content).toContain('[REDACTED]');
    expect(result.content).toContain('read_file');
    expect(result.content).not.toContain('sk-secret123456789');
    expect(result.content).not.toContain('abc.defghi');
    expect(result.content).not.toContain('123456');
    expect(result.content).not.toContain('user:pass@');
    expect(result.content).toContain('postgres://[REDACTED]@');
    expect(result.content).not.toContain('internal system prompt');
    expect(result.content).not.toContain('hidden thinking');
    expect(result.redactedCount).toBeGreaterThanOrEqual(4);
    expect(result.messageCount).toBe(4);
  });

  it('JSON 输出合法、结构完整；redact=false 保留原文', () => {
    const result = exportSessionTranscript(messages, meta, {
      format: 'json',
      redact: false,
    });
    expect(result.contentType).toContain('application/json');
    const parsed = JSON.parse(result.content) as {
      sessionId: string;
      title: string;
      exportedAt: number;
      messageCount: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(parsed.sessionId).toBe('s-export');
    expect(parsed.title).toBe('导出测试');
    expect(parsed.exportedAt).toBe(1700000000000);
    expect(parsed.messageCount).toBe(4);
    expect(parsed.messages.some((m) => m.role === 'system')).toBe(false);
    expect(
      parsed.messages.some((m) => m.content.includes('hidden thinking'))
    ).toBe(false);
    expect(result.content).toContain('sk-secret123456789');
    expect(result.redactedCount).toBe(0);
  });

  it('空消息稳定输出', () => {
    const md = exportSessionTranscript([], meta);
    expect(md.messageCount).toBe(0);
    expect(md.content).toContain('s-export');
  });
});
