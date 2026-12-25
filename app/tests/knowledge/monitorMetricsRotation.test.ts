/**
 * KnowledgeMonitor 指标文件轮转回归（P2-09）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-monitor-rotate-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('KnowledgeMonitor metrics 轮转', () => {
  it('超过 30 天的 metrics.jsonl 轮转为 .1 后写新文件', async () => {
    const dir = join(home, 'data', 'knowledge');
    mkdirSync(dir, { recursive: true });
    const metricsPath = join(dir, 'metrics.jsonl');
    writeFileSync(metricsPath, '{"old":true}\n', 'utf-8');
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(metricsPath, oldTime, oldTime);

    await knowledgeMonitor.record('new.metric', 2);

    expect(existsSync(`${metricsPath}.1`)).toBe(true);
    expect(readFileSync(`${metricsPath}.1`, 'utf-8')).toContain('"old":true');
    const current = readFileSync(metricsPath, 'utf-8');
    expect(current).toContain('new.metric');
    expect(current).not.toContain('"old":true');
  });
});
