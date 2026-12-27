/**
 * 日历 HTTP handlers 错误映射：按 CalendarError.code 返回 400/404，
 * 禁止依赖错误文案字符串匹配。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  handleCalendarDelete,
  handleCalendarExport,
  handleCalendarUpdate,
  handleCalendarUpdateStatus,
} from '../../src/modules/doc/api/officeHandlers';

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-cal-handler-'));
  prevHome = process.env.LIRI_HOME;
  process.env.LIRI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.LIRI_HOME;
  else process.env.LIRI_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function makeReq(url: string, body?: unknown): unknown {
  const req = new EventEmitter() as EventEmitter & {
    url: string;
    headers: Record<string, string>;
  };
  req.url = url;
  req.headers = { host: '127.0.0.1' };
  queueMicrotask(() => {
    if (body !== undefined) {
      req.emit('data', Buffer.from(JSON.stringify(body)));
    }
    req.emit('end');
  });
  return req;
}

async function callHandlerRaw(
  handler: (req: never, res: never) => Promise<void>,
  url: string,
  body?: unknown
): Promise<{ status: number; payload: string }> {
  let status = 0;
  let payload = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      payload = chunk ?? '';
    },
  };
  await handler(makeReq(url, body) as never, res as never);
  return { status, payload };
}

async function callHandler(
  handler: (req: never, res: never) => Promise<void>,
  url: string,
  body?: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { status, payload } = await callHandlerRaw(handler, url, body);
  return {
    status,
    body: payload ? (JSON.parse(payload) as Record<string, unknown>) : {},
  };
}

describe('日历 handlers 错误映射', () => {
  it('handleCalendarUpdate：非法 ID ⇒ 400，可读错误；不存在日程 ⇒ 404', async () => {
    const badId = await callHandler(
      handleCalendarUpdate,
      '/v1/calendar/events/bad$id',
      { summary: 'x' }
    );
    expect(badId.status).toBe(400);
    expect(String(badId.body.message)).toContain('非法的事件 ID');

    const missing = await callHandler(
      handleCalendarUpdate,
      '/v1/calendar/events/no-such-event',
      { summary: 'x' }
    );
    expect(missing.status).toBe(404);
    expect(String(missing.body.message)).toContain('不存在');
  });

  it('handleCalendarDelete：非法 ID ⇒ 400', async () => {
    const badId = await callHandler(
      handleCalendarDelete,
      '/v1/calendar/events/bad$id'
    );
    expect(badId.status).toBe(400);
    expect(String(badId.body.message)).toContain('非法的事件 ID');
  });

  it('handleCalendarDelete：不存在日程 ⇒ 404', async () => {
    const missing = await callHandler(
      handleCalendarDelete,
      '/v1/calendar/events/no-such-event'
    );
    expect(missing.status).toBe(404);
    expect(String(missing.body.message)).toContain('不存在');
  });

  it('handleCalendarExport：不存在日程 ⇒ 404', async () => {
    const missing = await callHandler(
      handleCalendarExport,
      '/v1/calendar/export/no-such-event'
    );
    expect(missing.status).toBe(404);
    expect(String(missing.body.message)).toContain('不存在');
  });

  it('handleCalendarExport：query/尾斜杠不污染 id；status 更新带 query 正常', async () => {
    const { CalendarTool } =
      await import('@openliri/office/calendar/CalendarTool');
    const cal = new CalendarTool();
    const event = await cal.add({
      summary: '导出测试',
      start: '2026-01-01T10:00:00Z',
      end: '2026-01-01T11:00:00Z',
    });

    const withQuery = await callHandlerRaw(
      handleCalendarExport,
      `/v1/calendar/export/${event.id}?download=1`
    );
    expect(withQuery.status).toBe(200);
    expect(withQuery.payload.startsWith('BEGIN:VCALENDAR')).toBe(true);

    const withSlash = await callHandlerRaw(
      handleCalendarExport,
      `/v1/calendar/export/${event.id}/`
    );
    expect(withSlash.status).toBe(200);

    const statusUpdate = await callHandler(
      handleCalendarUpdateStatus,
      `/v1/calendar/events/${event.id}/status?foo=1`,
      { status: 'completed' }
    );
    expect(statusUpdate.status).toBe(200);
  });

  it('handleCalendarUpdateStatus：不存在日程 ⇒ 404，非法状态 ⇒ 400', async () => {
    const missing = await callHandler(
      handleCalendarUpdateStatus,
      '/v1/calendar/events/no-such-event/status',
      { status: 'completed' }
    );
    expect(missing.status).toBe(404);
    expect(String(missing.body.message)).toContain('不存在');

    const invalidStatus = await callHandler(
      handleCalendarUpdateStatus,
      '/v1/calendar/events/any-id/status',
      { status: 'bogus' }
    );
    expect(invalidStatus.status).toBe(400);
    expect(String(invalidStatus.body.message)).toContain('无效的状态值');
  });
});
