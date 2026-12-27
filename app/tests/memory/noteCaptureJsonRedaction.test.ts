/**
 * Issue #1466: 自动沉淀脱敏应覆盖带引号的 JSON 键值与带空格引号值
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
  const root = mkdtempSync(join(tmpdir(), 'liri-note-json-redaction-'));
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

describe('自动沉淀 JSON 引号键值脱敏 (#1466)', () => {
  it('JSON 授权头 / api_key / 带空格引号密码完整脱敏', async () => {
    const dirs = makeDirs();
    try {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.jsonsecretpayload';
      const jsonSecret = 'json-secret-key';
      const spacedPass = 'my secret pass';
      const payload = JSON.stringify(
        {
          authorization: `Bearer ${jwt}`,
          api_key: jsonSecret,
          password: spacedPass,
        },
        null,
        2
      );
      const result = await captureTurnNote(
        {
          userContent: `记一下：\n${payload}`,
          assistantContent: 'ok',
          sessionId: 's-json-redact',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      expect(written).not.toContain(jwt);
      expect(written).not.toContain('jsonsecretpayload');
      expect(written).not.toContain(jsonSecret);
      expect(written).not.toContain(spacedPass);
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
