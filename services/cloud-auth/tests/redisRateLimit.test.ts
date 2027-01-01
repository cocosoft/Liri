import { describe, expect, it } from 'bun:test';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { RedisRateLimiter } from '../src/rateLimit';

function parseRespCommand(
  buffer: Buffer
): { args: string[]; rest: Buffer } | null {
  if (buffer.length === 0 || buffer[0] !== 0x2a) return null;
  const firstLineEnd = buffer.indexOf('\r\n');
  if (firstLineEnd === -1) return null;
  const count = Number(buffer.subarray(1, firstLineEnd).toString('utf8'));
  let offset = firstLineEnd + 2;
  const args: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset >= buffer.length || buffer[offset] !== 0x24) return null;
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) return null;
    const length = Number(buffer.subarray(offset + 1, lineEnd).toString('utf8'));
    const start = lineEnd + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    args.push(buffer.subarray(start, end).toString('utf8'));
    offset = end + 2;
  }
  return { args, rest: buffer.subarray(offset) };
}

async function startFakeRedisServer(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const buckets = new Map<string, { count: number; ttl: number }>();
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parseRespCommand(buffer);
        if (!parsed) break;
        buffer = Buffer.from(parsed.rest);
        const args = parsed.args;
        if (args[0] === 'EVAL') {
          const key = args[3] ?? '';
          const windowMs = Number(args[4] ?? 1000);
          const existing = buckets.get(key);
          const next = existing
            ? { count: existing.count + 1, ttl: windowMs }
            : { count: 1, ttl: windowMs };
          buckets.set(key, next);
          socket.write(`*2\r\n:${next.count}\r\n:${next.ttl}\r\n`);
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe('RedisRateLimiter', () => {
  it('shares fixed-window buckets through Redis EVAL and returns retry-after', async () => {
    const server = await startFakeRedisServer();
    const limiter = new RedisRateLimiter({
      url: `redis://127.0.0.1:${server.port}`,
      commandTimeoutMs: 1000,
    });
    try {
      const first = await limiter.consume('login:alice', 2, 60_000);
      const second = await limiter.consume('login:alice', 2, 60_000);
      const third = await limiter.consume('login:alice', 2, 60_000);
      expect(first.allowed).toBe(true);
      expect(second.allowed).toBe(true);
      expect(third.allowed).toBe(false);
      expect(third.retryAfterSeconds).toBe(60);
      const otherKey = await limiter.consume('login:bob', 1, 60_000);
      expect(otherKey.allowed).toBe(true);
    } finally {
      limiter.close();
      await server.close();
    }
  });

  it('falls back to a local limiter when Redis is unreachable', async () => {
    const server = await startFakeRedisServer();
    const port = server.port;
    await server.close();
    const limiter = new RedisRateLimiter({
      url: `redis://127.0.0.1:${port}`,
      commandTimeoutMs: 500,
    });
    try {
      const first = await limiter.consume('fallback-key', 1, 60_000);
      const second = await limiter.consume('fallback-key', 1, 60_000);
      expect(first.allowed).toBe(true);
      expect(second.allowed).toBe(false);
    } finally {
      limiter.close();
    }
  });
});
