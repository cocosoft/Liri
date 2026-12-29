/**
 * #1779：/voice WebSocket 后端会话建立/配置错误事件回归。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  handleVoiceUpgrade,
  closeAllVoiceSessions,
  getActiveVoiceSessionCount,
} from '@openliri/service/voice/VoiceGatewayBridge';
import { parseFrame } from '@openliri/service/voice/upgrade';

interface FakeSocket {
  handlers: Record<string, Array<(arg?: unknown) => void>>;
  writes: Buffer[];
  setKeepAlive(): void;
  setTimeout(): void;
  on(event: string, cb: (arg?: unknown) => void): FakeSocket;
  write(data: Buffer | string): boolean;
  end(): void;
  emit(event: string, arg?: unknown): void;
}

function createFakeSocket(): FakeSocket {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  const writes: Buffer[] = [];
  const socket = {
    handlers,
    writes,
    setKeepAlive() {},
    setTimeout() {},
    on(event: string, cb: (arg?: unknown) => void) {
      (handlers[event] ??= []).push(cb);
      return socket;
    },
    write(data: Buffer | string) {
      writes.push(
        typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
      );
      return true;
    },
    end() {},
    emit(event: string, arg?: unknown) {
      for (const cb of handlers[event] ?? []) cb(arg);
    },
  };
  return socket as unknown as FakeSocket;
}

function maskedTextFrame(obj: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(obj), 'utf-8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([
    Buffer.from([0x81, 0x80 | (payload.length <= 125 ? payload.length : 126)]),
    ...(payload.length > 125
      ? [Buffer.from([(payload.length >> 8) & 0xff, payload.length & 0xff])]
      : []),
    mask,
    masked,
  ]);
}

function makeUpgrade(socket: FakeSocket): {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  status: () => number;
} {
  let status = 0;
  const res = {
    socket,
    writeHead: (code: number) => {
      status = code;
    },
    end: () => {},
  } as unknown as http.ServerResponse;
  const req = {
    headers: {
      upgrade: 'websocket',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  } as unknown as http.IncomingMessage;
  return { req, res, status: () => status };
}

afterEach(() => {
  closeAllVoiceSessions();
});

describe('#1779 /voice 后端接入', () => {
  it('handleVoiceUpgrade 建立会话并返回 101 握手', () => {
    const socket = createFakeSocket();
    const { req, res, status } = makeUpgrade(socket);
    expect(handleVoiceUpgrade(req, res)).toBe(true);
    expect(status()).toBe(101);
    expect(getActiveVoiceSessionCount()).toBe(1);
  });

  it('缺少 Provider API Key 时返回明确 error 事件而非假连接成功', async () => {
    const oldGemini = process.env['GEMINI_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
    try {
      const socket = createFakeSocket();
      const { req, res } = makeUpgrade(socket);
      expect(handleVoiceUpgrade(req, res)).toBe(true);
      const frame = maskedTextFrame({
        type: 'session.config',
        provider: 'gemini',
      });
      socket.emit('data', frame);
      await new Promise((r) => setTimeout(r, 20));

      const events = socket.writes
        .map((buf) => parseFrame(buf))
        .filter(
          (f): f is NonNullable<typeof f> => f !== null && f.opcode === 0x1
        )
        .map(
          (f) =>
            JSON.parse(f.payload.toString('utf-8')) as Record<string, unknown>
        );
      const err = events.find((e) => e.type === 'error');
      expect(err).toBeDefined();
      expect(String(err?.message)).toContain('API Key');
    } finally {
      if (oldGemini === undefined) delete process.env['GEMINI_API_KEY'];
      else process.env['GEMINI_API_KEY'] = oldGemini;
    }
  });
});
