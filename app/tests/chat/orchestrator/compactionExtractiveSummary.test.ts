import { describe, expect, it } from 'bun:test';
import { buildExtractiveSummary } from '../../../src/chat/orchestrator/compactionCommit';

describe('压缩 checkpoint 摘要回退（DSH compaction-basic 语义）', () => {
  it('保留最近用户目标、最近助手进展与结构化事实，且确定性截断', () => {
    const summary = buildExtractiveSummary({
      messages: [
        {
          role: 'user',
          content: '旧目标',
        },
        {
          role: 'assistant',
          content: '旧结论',
        },
        {
          role: 'user',
          content: '请排查会话系统痛点并修复',
        },
        {
          role: 'assistant',
          content: '定位到 SessionSupervisor 每 5 分钟崩溃',
        },
        {
          role: 'assistant',
          blocks: [
            { type: 'thinking', text: '不应进入摘要的思考' },
            { type: 'text', text: '确认根因是 metadata 未实例化' },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: {
                name: 'file_read',
                arguments: '{"file_path":"E:\\\\docs\\\\design.pdf"}',
              },
            },
          ],
        },
      ],
      compactedRange: { startSeq: 10, endSeq: 20 },
    });
    expect(summary).toContain('seq 10–20');
    expect(summary).toContain('【当前任务目标】');
    expect(summary).toContain('请排查会话系统痛点并修复');
    expect(summary).toContain('【近期对话进展】');
    expect(summary).toContain('定位到 SessionSupervisor 每 5 分钟崩溃');
    expect(summary).toContain('确认根因是 metadata 未实例化');
    expect(summary).not.toContain('不应进入摘要的思考');
    expect(summary).toContain('【结构化事实（压缩时原样保留）】');
    expect(summary).toContain('E:\\docs\\design.pdf');
    expect(summary.indexOf('【当前任务目标】')).toBeLessThan(
      summary.indexOf('【近期对话进展】')
    );
    expect(summary.indexOf('【近期对话进展】')).toBeLessThan(
      summary.indexOf('【结构化事实（压缩时原样保留）】')
    );
  });

  it('后续短追问不覆盖真实任务目标', () => {
    const summary = buildExtractiveSummary({
      messages: [
        { role: 'user', content: '请排查会话系统痛点并修复' },
        { role: 'assistant', content: '已定位问题，正在修复' },
        { role: 'user', content: '请继续' },
        { role: 'user', content: '你中断了？' },
      ],
      compactedRange: { startSeq: 1, endSeq: 10 },
    });
    expect(summary).toContain('请排查会话系统痛点并修复');
    expect(summary).not.toContain('【当前任务目标】\n请继续');
    expect(summary).not.toContain('【当前任务目标】\n你中断了？');
  });

  it('仅工具消息无文本仍输出结构化事实；完全空内容返回空串；超长截断', () => {
    const factsOnly = buildExtractiveSummary({
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: {
                name: 'bash',
                arguments: '{"command":"python extract.py"}',
              },
            },
          ],
        },
      ],
      compactedRange: { startSeq: 1, endSeq: 2 },
    });
    expect(factsOnly).toContain('python extract.py');
    expect(factsOnly).not.toContain('【当前任务目标】');

    expect(
      buildExtractiveSummary({
        messages: [{ role: 'assistant', content: '' }],
        compactedRange: { startSeq: 1, endSeq: 2 },
      })
    ).toBe('');

    const long = buildExtractiveSummary({
      messages: [{ role: 'user', content: 'a'.repeat(2000) }],
      compactedRange: { startSeq: 1, endSeq: 2 },
    });
    expect(long).toContain('…');
    expect(long.length).toBeLessThan(1000);
  });
});
