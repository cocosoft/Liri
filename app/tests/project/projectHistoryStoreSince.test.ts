import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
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

function makeHome(): string {
  const home = join(
    tmpdir(),
    `history-since-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(home, { recursive: true });
  homes.push(home);
  return home;
}

afterAll(() => {
  setUserDataDirOverride(previousOverride);
  for (const home of homes) {
    try {
      rmSync(home, { force: true, recursive: true });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

describe('ProjectHistoryStore.read(since) — 时间比较与时区', () => {
  it('带时区偏移的 since 按真实时间过滤', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      const projectId = `p-history-since-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const dir = join(resolveDataSubDir('history'), projectId);
      mkdirSync(dir, { recursive: true });
      const entries = [
        { ts: '2026-12-27T11:30:00.000Z', summary: 'early' },
        { ts: '2026-12-27T12:30:00.000Z', summary: 'mid' },
        { ts: '2026-12-27T13:30:00.000Z', summary: 'late' },
      ].map((e) => ({
        ...e,
        sessionId: 's-since',
        type: 'message',
        internal: false,
      }));
      writeFileSync(
        join(dir, '2026-12-27.jsonl'),
        entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
        'utf8'
      );

      const store = createProjectHistoryStore(projectId);
      expect(
        store.read('2026-12-27T20:00:00+08:00').map((e) => e.summary)
      ).toEqual(['mid', 'late']);
      expect(store.read('2026-12-27').map((e) => e.summary)).toEqual([
        'early',
        'mid',
        'late',
      ]);
      expect(store.read('not-a-date')).toEqual([]);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
