/**
 * AuthCodeListener 固定端口空闲超时回归（issue #1130）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthCodeListener } from '@openliri/infra/system/auth/auth-code-listener';

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('AuthCodeListener 固定端口空闲超时（issue #1130）', () => {
  it('start(port) 启动 idleTimer，close 清理并置空', async () => {
    const port = await freePort();
    const listener = new AuthCodeListener('/callback', port);
    const internals = listener as unknown as { idleTimer: unknown };
    try {
      await listener.start(port);
      expect(internals.idleTimer).not.toBeNull();
    } finally {
      listener.close();
    }
    expect(internals.idleTimer).toBeNull();
  });
});
