/** Issue #2825：续跑收尾折叠重复消息投影，确保 messages.jsonl 行数 == 唯一 messageId 数。 */
import { describe, expect, it } from 'bun:test';
import { persistResumeFinalMessage } from '../../src/chat/manager/streamResumeSupport';

describe('persistResumeFinalMessage (#2825)', () => {
  it('续跑收尾调用 foldMessageProjection 折叠重复快照', async () => {
    const calls: string[] = [];
    const emitted: unknown[] = [];
    await persistResumeFinalMessage(
      'sess-fold',
      { metadata: {}, messages: [] } as never,
      { id: 'a-final', role: 'assistant', content: 'done' } as never,
      {
        emitMessageProjection: async (ev: unknown) => {
          emitted.push(ev);
        },
        foldMessageProjection: async (sid: string) => {
          calls.push(sid);
        },
      } as never
    );
    expect(emitted).toHaveLength(1);
    expect(calls).toEqual(['sess-fold']);
  });
});
