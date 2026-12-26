import { describe, expect, it } from 'bun:test';
import {
  formatGlobalSearchSseEvent,
  parseGlobalEventSearchParams,
} from '../../src/infrastructure/http/handlers/session-global-event-search-params';

describe('全局搜索流式参数解析与 SSE 格式', () => {
  it('解析/校验 q、limit、kinds、surface、types、moduleType、includeArchived', () => {
    const ok = parseGlobalEventSearchParams(
      new URL(
        'http://x/search/events/stream?q=hello&limit=500&kinds=message,tool&surface=current,shadowed&types=user/message&moduleType=project&includeArchived=true'
      )
    );
    expect(ok).toEqual({
      ok: true,
      params: {
        q: 'hello',
        limit: 100,
        kinds: ['message', 'tool'],
        types: ['user/message'],
        surfaces: ['current', 'shadowed'],
        moduleType: 'project',
        includeArchived: true,
      },
    });
    expect(parseGlobalEventSearchParams(new URL('http://x/s?q='))).toEqual({
      ok: false,
      message: '缺少搜索关键词 q',
    });
    expect(
      parseGlobalEventSearchParams(new URL('http://x/s?q=a&limit=0'))
    ).toEqual({ ok: false, message: 'limit must be a positive integer' });
    expect(
      parseGlobalEventSearchParams(new URL('http://x/s?q=a&kinds=bad'))
    ).toEqual({ ok: false, message: 'kinds 仅支持 message/tool' });
    expect(
      parseGlobalEventSearchParams(new URL('http://x/s?q=a&surface=bad'))
    ).toEqual({
      ok: false,
      message: 'surface 仅支持 current/shadowed/log-only',
    });
  });

  it('SSE 事件格式为 event + data + 空行', () => {
    expect(
      formatGlobalSearchSseEvent('partial', { type: 'partial', hits: [] })
    ).toBe('event: partial\ndata: {"type":"partial","hits":[]}\n\n');
    expect(formatGlobalSearchSseEvent('final', { hits: [1] })).toContain(
      'event: final\n'
    );
    expect(formatGlobalSearchSseEvent('error', { error: 'x' })).toContain(
      'event: error\n'
    );
  });
});
