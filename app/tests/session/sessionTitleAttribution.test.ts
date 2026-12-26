import { describe, expect, it } from 'bun:test';
import {
  collectSessionTitleAttribution,
  SessionTitling,
} from '../../../packages/service/src/runtime/api/sessionTitling';

describe('标题事件来源归因（DSH session-title 对齐）', () => {
  it('从首条 user/assistant 消息与 metadata 提取归因，未知不造值', () => {
    expect(
      collectSessionTitleAttribution({
        metadata: { model: 'm-1', providerId: 'p-1' },
        messages: [
          { role: 'assistant', lastEventSeq: 5 },
          { role: 'user', lastEventSeq: 2 },
          { role: 'user', lastEventSeq: 9 },
        ],
      })
    ).toEqual({
      messageSeqs: [2, 5],
      model: 'm-1',
      providerId: 'p-1',
    });
    expect(collectSessionTitleAttribution({ metadata: {} })).toEqual({});
    expect(collectSessionTitleAttribution(undefined)).toEqual({});
    expect(
      collectSessionTitleAttribution({
        metadata: { model: '', providerId: 123 },
        messages: [{ role: 'user', lastEventSeq: -1 }],
      })
    ).toEqual({});
  });

  it('_appendTitleEvent 落盘归因字段，未知字段省略', async () => {
    const appended: Array<Record<string, unknown>> = [];
    const chatManager = {
      appendStreamEvent: async (
        _sid: string,
        event: Record<string, unknown>
      ) => {
        appended.push(event);
        return { ok: true };
      },
    };
    const titling = new SessionTitling({
      getChatManager: () => chatManager as never,
    });
    const priv = titling as unknown as {
      _appendTitleEvent: (
        sid: string,
        title: string,
        source: 'final',
        attribution?: {
          messageSeqs?: number[];
          model?: string;
          providerId?: string;
          route?: string;
        }
      ) => Promise<void>;
    };
    await priv._appendTitleEvent('s1', 'Title', 'final', {
      messageSeqs: [2, 5],
      model: 'm-1',
      providerId: 'p-1',
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      type: 'session/title',
      sessionId: 's1',
      data: {
        title: 'Title',
        source: 'final',
        messageSeqs: [2, 5],
        model: 'm-1',
        providerId: 'p-1',
      },
    });
    expect('route' in (appended[0].data as object)).toBe(false);

    await priv._appendTitleEvent('s1', 'Manual', 'final', {});
    expect(appended[1].data as Record<string, unknown>).toEqual({
      title: 'Manual',
      source: 'final',
    });
  });
});
