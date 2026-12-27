/**
 * AuthCodeListener state 恒定时间校验回归（issue #1084）
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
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

function sendCallback(url: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume();
      res.on('end', () => resolve());
    });
    req.on('error', reject);
  });
}

describe('AuthCodeListener state 恒定时间校验（issue #1084）', () => {
  it('使用 timingSafeEqual 恒定时间比较', () => {
    const src = readFileSync(
      new URL(
        '../../../packages/infra/src/system/auth/auth-code-listener.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain('timingSafeEqual');
  });

  it('错误 state 返回 400 并拒绝；正确 state resolve code', async () => {
    const wrongPort = await freePort();
    const wrongListener = new AuthCodeListener('/callback', wrongPort);
    await wrongListener.start(wrongPort);
    try {
      const waiting = wrongListener.waitForAuthorization(
        'state-abc',
        async () => {
          await sendCallback(
            `http://127.0.0.1:${wrongPort}/callback?code=c&state=wrong`
          );
        }
      );
      await expect(waiting).rejects.toThrow('Invalid state parameter');
    } finally {
      wrongListener.close();
    }

    const okPort = await freePort();
    const okListener = new AuthCodeListener('/callback', okPort);
    await okListener.start(okPort);
    try {
      const waiting = okListener.waitForAuthorization('state-ok', async () => {
        await sendCallback(
          `http://127.0.0.1:${okPort}/callback?code=ok-code&state=state-ok`
        );
      });
      await expect(waiting).resolves.toBe('ok-code');
    } finally {
      okListener.close();
    }
  });
});
