/**
 * Issue #1651：KnowledgeMonitor.record value 有限数字归一。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { knowledgeMonitor } from '@openliri/knowledge/KnowledgeMonitor';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-monitor-value-guard-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('KnowledgeMonitor 指标值归一', () => {
  it('NaN/Infinity value 归一有限数字；正常指标不回归', async () => {
    await knowledgeMonitor.record('m', Number.NaN);
    await knowledgeMonitor.record('m2', Infinity);
    await knowledgeMonitor.record('ok', 2, { a: 'b' });

    const path = join(home, 'data', 'knowledge', 'metrics.jsonl');
    const lines = readFileSync(path, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(3);
    const events = lines.map(
      (l) => JSON.parse(l) as { name: string; value: unknown; tags?: unknown }
    );
    expect(events[0]?.value).toBe(0);
    expect(events[1]?.value).toBe(0);
    expect(events[2]?.value).toBe(2);
    expect(events[2]?.tags).toEqual({ a: 'b' });
  });
});
