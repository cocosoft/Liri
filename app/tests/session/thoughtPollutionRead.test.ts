/** Issue #2817 三次修复：后端读路径清理无 thinking 块的 think-only 投影污染。 */
import { describe, expect, it } from 'bun:test';
import { stripThinkOnlyProjectedText } from '@openliri/service/runtime/api/thoughtPollution';

describe('stripThinkOnlyProjectedText (#2817)', () => {
  it('无 assistant/text 事件且 text 与 thinking 一致 ⇒ 清理正文/text 块', () => {
    const msg = {
      id: 'a1',
      role: 'assistant',
      content: '为了效率,我先并行 todo_write + bash。',
      blocks: [
        { id: 's', type: 'status', content: '执行 2 个工具调用' },
        { id: 'tc', type: 'tool_call', toolCallId: 'c1' },
        {
          id: 'tx',
          type: 'text',
          content: '为了效率,我先并行 todo_write + bash。',
        },
      ],
    };
    const events = [
      {
        type: 'assistant/thinking',
        data: {
          messageId: 'a1',
          content: '为了效率,我先并行 todo_write + bash。',
        },
      },
      {
        type: 'assistant/tool_call',
        data: { messageId: 'a1', toolCallId: 'c1', name: 'bash' },
      },
    ];
    const out = stripThinkOnlyProjectedText([msg], events);
    expect(out[0].content).toBe('');
    expect(out[0].blocks?.some((b) => b.type === 'text')).toBe(false);
    expect(out[0].blocks?.some((b) => b.type === 'tool_call')).toBe(true);
  });

  it('存在 assistant/text 事件 ⇒ 正常正文保留', () => {
    const msg = {
      id: 'a2',
      role: 'assistant',
      content: '正常答复',
      blocks: [{ id: 'tx', type: 'text', content: '正常答复' }],
    };
    const events = [
      {
        type: 'assistant/thinking',
        data: { messageId: 'a2', content: '内部思考' },
      },
      {
        type: 'assistant/text',
        data: { messageId: 'a2', content: '正常答复' },
      },
    ];
    const out = stripThinkOnlyProjectedText([msg], events);
    expect(out[0].content).toBe('正常答复');
    expect(out[0].blocks).toHaveLength(1);
  });
});
