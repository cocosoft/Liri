/**
 * Issue #1329: 审计日志轮转期间并发追加不得丢失条目
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import {
  appendNoteAudit,
  NOTE_AUDIT_KEEP_LINES,
} from '../../src/infrastructure/http/handlers/notebook-store';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-audit-concurrency-'));
  setUserDataDirOverride(root);
});

afterAll(() => {
  setUserDataDirOverride(null);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('审计日志并发轮转 (#1329)', () => {
  it('超限轮转时 40 条并发追加全部保留', async () => {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const auditPath = join(dataDir, 'notes-audit.log');
    const lines = Array.from({ length: 15000 }, (_, i) =>
      JSON.stringify({
        timestamp: i,
        action: 'update',
        target: { title: `old-${i}` },
        result: 'success',
      })
    );
    writeFileSync(auditPath, `${lines.join('\n')}\n`, 'utf8');

    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        appendNoteAudit({
          timestamp: 100000 + i,
          action: 'create',
          target: { title: `concurrent-${i}` },
          result: 'success',
        })
      )
    );

    const after = readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const entries = after.map(
      (line) =>
        JSON.parse(line) as {
          target?: { title?: string };
        }
    );
    const concurrentTitles = entries
      .map((entry) => entry.target?.title)
      .filter((title) => title?.startsWith('concurrent-'));
    expect(concurrentTitles).toHaveLength(40);
    expect(entries.some((entry) => entry.target?.title === 'old-0')).toBe(
      false
    );
    expect(entries.some((entry) => entry.target?.title === 'old-14999')).toBe(
      true
    );
    expect(after.length).toBeLessThanOrEqual(NOTE_AUDIT_KEEP_LINES + 40);
  });
});
