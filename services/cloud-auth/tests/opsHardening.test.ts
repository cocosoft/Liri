import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { sha256Hex } from '../src/crypto';
import { HttpError } from '../src/errors';
import { createHttpApp } from '../src/httpApp';
import { JwtKeyRing } from '../src/jwt';

describe('key retention and audit export', () => {
  it('drops non-active keys after the configured retention window', () => {
    let now = 1_800_000_000_000;
    const ring = new JwtKeyRing({
      now: () => now,
      keyRetentionMs: 1_000,
    });
    const oldKid = ring.activeKid;
    const iat = Math.floor(now / 1000);
    const oldToken = ring.sign({
      iss: 'https://auth.test',
      sub: 'user_1',
      aud: 'openliri-cloud-api',
      iat,
      exp: iat + 600,
      tid: 'tenant_1',
      sid: 'session_1',
    });
    now += 2_000;
    const rotated = ring.rotate();
    expect(rotated.kid).not.toBe(oldKid);
    expect(ring.jwks().keys.map((key) => key.kid)).toEqual([rotated.kid]);
    expect(() =>
      ring.verify(oldToken, {
        issuer: 'https://auth.test',
        audience: 'openliri-cloud-api',
        clockSkewSeconds: 60,
      })
    ).toThrow(HttpError);
  });

  it('exports audit events to admin token holders with pagination and hashes', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: {
        issuer: 'https://auth.test',
        adminTokenHash: sha256Hex('admin-secret'),
      },
    });
    const app = createHttpApp(core);
    const register = await app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'correct-password',
          name: 'Alice',
        }),
      })
    );
    expect(register.status).toBe(201);

    const unauthorized = await app.handle(
      new Request('https://auth.test/admin/audit/export')
    );
    expect(unauthorized.status).toBe(401);

    const events: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      pages += 1;
      const query = cursor
        ? `?limit=1&cursor=${encodeURIComponent(cursor)}`
        : '?limit=1';
      const response = await app.handle(
        new Request(`https://auth.test/admin/audit/export${query}`, {
          headers: { authorization: 'Bearer admin-secret' },
        })
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as any;
      events.push(...body.events);
      cursor = body.nextCursor;
    } while (cursor && pages < 20);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].eventHash).toBeDefined();
    expect(JSON.stringify(events)).not.toContain('correct-password');
  });
});
