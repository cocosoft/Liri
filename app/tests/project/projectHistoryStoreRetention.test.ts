/**
 * #1046：项目历史保留策略与读取 limit 回归。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getUserDataDirOverride,
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { createProjectHistoryStore } from '@modules/project/ProjectHistoryStore';

const homes: string[] = [];
const previousOverride = getUserDataDirOverride();
const oldRetention = process.env['LIRI_PROJECT_HISTORY_RETENTION_DAYS'];
const oldMaxFiles = process.env['LIRI_PROJECT_HISTORY_MAX_FILES'];

function makeHome(): string {
  const home = join(
    tmpdir(),
    `history-retention-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(home, { recursive: true });
  homes.push(home);
  return home;
}

function localDate(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function writeDayFile(projectId: string, date: string, summary: string): void {
  const dir = join(resolveDataSubDir('history'), projectId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${date}.jsonl`),
    JSON.stringify({
      ts: new Date(`${date}T12:00:00`).toISOString(),
      sessionId: 's-retention',
      type: 'message',
      summary,
    }) + '\n',
    'utf8'
  );
}

afterEach(() => {
  if (oldRetention === undefined)
    delete process.env['LIRI_PROJECT_HISTORY_RETENTION_DAYS'];
  else process.env['LIRI_PROJECT_HISTORY_RETENTION_DAYS'] = oldRetention;
  if (oldMaxFiles === undefined)
    delete process.env['LIRI_PROJECT_HISTORY_MAX_FILES'];
  else process.env['LIRI_PROJECT_HISTORY_MAX_FILES'] = oldMaxFiles;
  setUserDataDirOverride(previousOverride);
});

afterAll(() => {
  setUserDataDirOverride(previousOverride);
  for (const home of homes) {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // @ignore-catch test cleanup failure ignored
    }
  }
});

describe('#1046 ProjectHistoryStore 保留与 limit', () => {
  it('append 清理超过保留天数的旧日文件', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    process.env['LIRI_PROJECT_HISTORY_RETENTION_DAYS'] = '2';
    process.env['LIRI_PROJECT_HISTORY_MAX_FILES'] = '366';
    const projectId = `p-retention-days-${Date.now()}`;
    writeDayFile(projectId, localDate(-5), 'old');
    writeDayFile(projectId, localDate(-1), 'recent');
    const store = createProjectHistoryStore(projectId);
    store.append({ sessionId: 's-retention', type: 'message', summary: 'now' });

    const dir = join(resolveDataSubDir('history'), projectId);
    const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    expect(files).not.toContain(`${localDate(-5)}.jsonl`);
    expect(files).toContain(`${localDate(-1)}.jsonl`);
    expect(files).toContain(`${localDate(0)}.jsonl`);
  });

  it('append 按最大日文件数清理最旧文件', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    process.env['LIRI_PROJECT_HISTORY_RETENTION_DAYS'] = '365';
    process.env['LIRI_PROJECT_HISTORY_MAX_FILES'] = '2';
    const projectId = `p-retention-files-${Date.now()}`;
    writeDayFile(projectId, localDate(-5), 'a');
    writeDayFile(projectId, localDate(-4), 'b');
    writeDayFile(projectId, localDate(-3), 'c');
    const store = createProjectHistoryStore(projectId);
    store.append({ sessionId: 's-retention', type: 'message', summary: 'now' });

    const dir = join(resolveDataSubDir('history'), projectId);
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort();
    expect(files).toHaveLength(2);
    expect(files).toContain(`${localDate(0)}.jsonl`);
    expect(files).toContain(`${localDate(-3)}.jsonl`);
  });

  it('read/getGrouped 支持 limit 仅返回最近 N 条', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    const projectId = `p-limit-${Date.now()}`;
    const today = localDate(0);
    const dir = join(resolveDataSubDir('history'), projectId);
    mkdirSync(dir, { recursive: true });
    const entries = ['一', '二', '三'].map((summary, i) => ({
      ts: `2026-12-29T0${i + 1}:00:00.000Z`,
      sessionId: 's-limit',
      type: 'message',
      summary,
    }));
    writeFileSync(
      join(dir, `${today}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );
    const store = createProjectHistoryStore(projectId);
    expect(store.read(undefined, { limit: 2 }).map((e) => e.summary)).toEqual([
      '二',
      '三',
    ]);
    expect(store.read(undefined, 1).map((e) => e.summary)).toEqual(['三']);
    const groups = store.getGrouped(undefined, 2);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.itemCount).toBe(2);
    expect(groups[0]!.items.map((e) => e.summary)).toEqual(['三', '二']);
    expect(existsSync(join(dir, `${today}.jsonl`))).toBe(true);
  });
});
