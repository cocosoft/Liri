import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuth } from '../src/cloudAuth';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function keyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-keys-'));
  dirs.push(dir);
  return join(dir, 'signing-keys.json');
}

function claims(nowMs: number) {
  const iat = Math.floor(nowMs / 1000);
  return {
    iss: 'https://auth.test',
    sub: 'user_1',
    aud: 'openliri-cloud-api',
    iat,
    exp: iat + 600,
    tid: 'tenant_1',
    sid: 'session_1',
  };
}

describe('persistent signing keys', () => {
  it('persists private keys on first start and reloads the same active key', () => {
    const path = keyPath();
    const nowMs = 1_800_000_000_000;
    const now = () => nowMs;
    const first = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyFilePath: path,
    });
    expect(existsSync(path)).toBe(true);
    const firstKid = first.keyRing.activeKid;
    const token = first.keyRing.sign(claims(nowMs));
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      version: number;
      keys: Array<{ kid: string; privateJwk: Record<string, unknown> }>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.keys[0]?.kid).toBe(firstKid);
    expect(parsed.keys[0]?.privateJwk.d).toBeDefined();
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }

    const second = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyFilePath: path,
    });
    expect(second.keyRing.activeKid).toBe(firstKid);
    expect(
      second.keyRing.verify(token, {
        issuer: 'https://auth.test',
        audience: 'openliri-cloud-api',
        clockSkewSeconds: 60,
      }).sub
    ).toBe('user_1');
    first.close();
    second.close();
  });

  it('persists rotations and keeps verifying old tokens after restart', () => {
    const path = keyPath();
    const nowMs = 1_800_000_000_000;
    const now = () => nowMs;
    const first = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyFilePath: path,
    });
    const oldToken = first.keyRing.sign(claims(nowMs));
    const oldKid = first.keyRing.activeKid;
    const rotated = first.keyRing.rotate();
    expect(rotated.kid).not.toBe(oldKid);

    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      keys: Array<{ kid: string }>;
    };
    expect(parsed.keys.length).toBeGreaterThanOrEqual(2);
    expect(parsed.keys[0]?.kid).toBe(rotated.kid);

    const reloaded = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyFilePath: path,
    });
    expect(reloaded.keyRing.activeKid).toBe(rotated.kid);
    expect(
      reloaded.keyRing.verify(oldToken, {
        issuer: 'https://auth.test',
        audience: 'openliri-cloud-api',
        clockSkewSeconds: 60,
      }).sub
    ).toBe('user_1');
    const newToken = reloaded.keyRing.sign(claims(nowMs));
    const header = JSON.parse(
      Buffer.from(newToken.split('.')[0] ?? '', 'base64url').toString('utf8')
    ) as { kid: string };
    expect(header.kid).toBe(rotated.kid);
    first.close();
    reloaded.close();
  });
});
