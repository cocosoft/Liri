/**
 * 流式 STT 会话上限回归（P1-03）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import {
  upgradeSTTStreamConnection,
  closeAllSTTStreamSessions,
  getActiveSTTStreamCount,
  MAX_ACTIVE_STT_STREAM_SESSIONS,
} from '@openliri/service/voice/STTStreamServer';

function upgradeOnce(): {
  conn: unknown;
  status: number;
} {
  let status = 0;
  const socket = {
    setKeepAlive: () => {},
    setTimeout: () => {},
    on: () => {},
    write: () => true,
    end: () => {},
  };
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: () => {},
    socket,
  } as unknown as http.ServerResponse;
  const req = {
    headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  } as unknown as http.IncomingMessage;
  const conn = upgradeSTTStreamConnection(req, res);
  return { conn, status };
}

afterEach(() => {
  closeAllSTTStreamSessions();
});

describe('STTStreamServer session cap', () => {
  it('超过最大活跃会话数时拒绝升级并返回 503', () => {
    for (let i = 0; i < MAX_ACTIVE_STT_STREAM_SESSIONS; i++) {
      const { conn } = upgradeOnce();
      expect(conn).not.toBeNull();
    }
    expect(getActiveSTTStreamCount()).toBe(MAX_ACTIVE_STT_STREAM_SESSIONS);

    const overflow = upgradeOnce();
    expect(overflow.conn).toBeNull();
    expect(overflow.status).toBe(503);
    expect(getActiveSTTStreamCount()).toBe(MAX_ACTIVE_STT_STREAM_SESSIONS);
  });
});
