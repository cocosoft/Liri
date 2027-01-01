import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';
import { StoreRateLimiter } from '../src/rateLimit';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('shared SQLite rate limiter', () => {
  it('shares rate-limit buckets across instances and restarts using the same database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-rate-'));
    dirs.push(dir);
    const dbPath = join(dir, 'rate.sqlite');
    const now = () => 1_800_000_000_000;

    const firstCore = new CloudAuth({
      dbPath,
      now,
      config: {
        issuer: 'https://auth.test',
        rateLimits: { registerMax: 1, windowSeconds: 60 },
      },
    });
    const firstApp = createHttpApp(firstCore, {
      rateLimiter: new StoreRateLimiter(firstCore.store, firstCore.now),
    });
    const first = await firstApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'one@example.test',
          password: 'correct-password',
          name: 'One',
        }),
      })
    );
    expect(first.status).toBe(201);
    firstCore.close();

    const secondCore = new CloudAuth({
      dbPath,
      now,
      config: {
        issuer: 'https://auth.test',
        rateLimits: { registerMax: 1, windowSeconds: 60 },
      },
    });
    const secondApp = createHttpApp(secondCore, {
      rateLimiter: new StoreRateLimiter(secondCore.store, secondCore.now),
    });
    const second = await secondApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'two@example.test',
          password: 'correct-password',
          name: 'Two',
        }),
      })
    );
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeDefined();
    secondCore.close();
  });
});
