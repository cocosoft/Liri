/**
 * WakeWebSocketServer 客户端掩码帧解析回归（Issue #1522）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import {
  handleWakeUpgrade,
  closeAllWakeConnections,
  getWakeClientCount,
} from '@openliri/service/voice/WakeWebSocketServer';
import { parseFrame } from '@openliri/service/voice/upgrade';

interface FakeSocket {
  handlers: Record<string, Array<(arg?: unknown) => void>>;
  writes: Buffer[];
  setKeepAlive(): void;
  setTimeout(): void;
  on(event: string, cb: (arg?: unknown) => void): FakeSocket;
  write(data: Buffer): boolean;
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
    write(data: Buffer) {
      writes.push(Buffer.from(data));
      return true;
    },
    end() {},
    emit(event: string, arg?: unknown) {
      for (const cb of handlers[event] ?? []) cb(arg);
    },
  };
  return socket as unknown as FakeSocket;
}

afterEach(() => {
  closeAllWakeConnections();
});

describe('WakeWebSocketServer 掩码帧', () => {
  it('masked PING 帧解析正确并回传相同 payload 的 PONG', () => {
    const socket = createFakeSocket();
    const res = {
      writeHead() {},
      end() {},
      socket,
    } as unknown as http.ServerResponse;
    const req = {
      headers: {
        upgrade: 'websocket',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    } as unknown as http.IncomingMessage;

    expect(handleWakeUpgrade(req, res)).toBe(true);
    expect(getWakeClientCount()).toBe(1);

    const payload = Buffer.from('hi');
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    const frame = Buffer.concat([
      Buffer.from([0x89, 0x80 | payload.length]),
      mask,
      masked,
    ]);

    socket.emit('data', frame);

    const frames = socket.writes
      .map((buf) => parseFrame(buf))
      .filter((f): f is NonNullable<typeof f> => f !== null);
    const pong = frames.find((f) => f.opcode === 0xa);
    expect(pong).toBeDefined();
    expect(pong!.payload.toString()).toBe('hi');
  });
});
