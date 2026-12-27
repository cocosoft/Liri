/**
 * Issue #1576: 自动沉淀脱敏应识别并整体替换 PEM/PGP 私钥块
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTurnNote } from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-pem-redaction-'));
  const notesDir = join(root, 'data', 'notebooks');
  const quickNotesDir = join(root, 'knowledge', 'quick-notes');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(quickNotesDir, { recursive: true });
  return {
    notesDir,
    quickNotesDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('自动沉淀 PEM 私钥块脱敏 (#1576)', () => {
  it('PRIVATE KEY / RSA / OPENSSH / PGP 私钥块整体脱敏', async () => {
    const dirs = makeDirs();
    try {
      const pemBody =
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7se' +
        'cretPemBodyLine';
      const pgpBody = 'pgp-secret-private-key-body';
      const result = await captureTurnNote(
        {
          userContent:
            `记一下：\n` +
            `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n` +
            `-----BEGIN RSA PRIVATE KEY-----\nrsa-secret-body\n-----END RSA PRIVATE KEY-----\n` +
            `-----BEGIN OPENSSH PRIVATE KEY-----\nopenssh-secret-body\n-----END OPENSSH PRIVATE KEY-----\n` +
            `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${pgpBody}\n-----END PGP PRIVATE KEY BLOCK-----`,
          assistantContent: 'ok',
          sessionId: 's-pem-redact',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      for (const secret of [
        pemBody,
        'secretPemBodyLine',
        'rsa-secret-body',
        'openssh-secret-body',
        pgpBody,
        'BEGIN PRIVATE KEY',
        'BEGIN RSA PRIVATE KEY',
        'BEGIN OPENSSH PRIVATE KEY',
        'BEGIN PGP PRIVATE KEY BLOCK',
      ]) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
