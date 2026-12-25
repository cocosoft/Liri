/**
 * 旧会话不变量只读审计：输出历史 ILLEGAL_TRANSITION，不修改文件。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { auditLegacySessionInvariants } from '@modules/session/storage/LegacySessionInvariantAudit';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-invariant-audit-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(seq: number, sessionId: string, type: string, data: unknown) {
  return JSON.stringify({
    type,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    data,
  });
}

describe('旧会话不变量只读审计', () => {
  test('发现非法迁移并输出审计项；文件字节保持不变', async () => {
    const root = newRoot();
    const badDir = join(root, 'hashA', 'session_bad');
    const okDir = join(root, 'hashA', 'session_ok');
    mkdirSync(badDir, { recursive: true });
    mkdirSync(okDir, { recursive: true });
    const badPath = join(badDir, 'events.jsonl');
    const badRaw =
      [
        ev(1, 'session_bad', 'turn/end', { turn: 1, finishReason: 'stop' }),
      ].join('\n') + '\n';
    writeFileSync(badPath, badRaw, 'utf-8');
    writeFileSync(
      join(okDir, 'events.jsonl'),
      [
        ev(1, 'session_ok', 'turn/start', { turn: 1 }),
        ev(2, 'session_ok', 'turn/end', { turn: 1, finishReason: 'stop' }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const result = await auditLegacySessionInvariants({
      sessionsRoot: root,
    });
    expect(result.scanned).toBe(2);
    expect(result.withViolations).toBe(1);
    expect(result.totalViolations).toBeGreaterThanOrEqual(1);
    const entry = result.entries[0];
    expect(entry?.sessionId).toBe('session_bad');
    expect(entry?.violations.some((v) => v.code === 'ILLEGAL_TRANSITION')).toBe(
      true
    );
    expect(readFileSync(badPath, 'utf-8')).toBe(badRaw);

    const filtered = await auditLegacySessionInvariants({
      sessionsRoot: root,
      sessionId: 'session_ok',
    });
    expect(filtered.scanned).toBe(1);
    expect(filtered.withViolations).toBe(0);
  });
});
