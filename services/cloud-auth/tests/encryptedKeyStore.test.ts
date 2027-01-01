import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuth } from '../src/cloudAuth';
import { EncryptedFileSigningKeyStore } from '../src/keyStore';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('encrypted signing key store', () => {
  it('encrypts private keys at rest and reloads with the same passphrase', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-encrypted-keys-'));
    dirs.push(dir);
    const path = join(dir, 'signing-keys.json');
    const nowMs = 1_800_000_000_000;
    const now = () => nowMs;
    const store = new EncryptedFileSigningKeyStore(path, 'correct passphrase');
    const first = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyStore: store,
    });
    const kid = first.keyRing.activeKid;
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as {
      version: number;
      salt: string;
      data: string;
    };
    expect(parsed.version).toBe(2);
    expect(parsed.data.length).toBeGreaterThan(32);
    expect(raw).not.toContain(kid);
    expect(raw).not.toContain('privateJwk');
    expect(raw).not.toContain('"d"');
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }

    const second = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyStore: new EncryptedFileSigningKeyStore(path, 'correct passphrase'),
    });
    expect(second.keyRing.activeKid).toBe(kid);
    expect(
      () =>
        new CloudAuth({
          dbPath: ':memory:',
          now,
          config: { issuer: 'https://auth.test' },
          keyStore: new EncryptedFileSigningKeyStore(path, 'wrong passphrase'),
        })
    ).toThrow();
    first.close();
    second.close();
  });
});
