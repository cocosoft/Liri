import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getUserDataDirOverride,
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ProjectHistoryStore } from '@modules/project/ProjectHistoryStore';

const homes: string[] = [];
const previousOverride = getUserDataDirOverride();

function makeHome(): string {
  const home = join(
    tmpdir(),
    `history-local-date-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(home, { recursive: true });
  homes.push(home);
  return home;
}

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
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

describe('ProjectHistoryStore.getGrouped — dates 本地日期口径', () => {
  it('本地凌晨条目 dates 与本地归档日期一致', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    const previousTz = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    try {
      const projectId = `p-history-local-${Date.now()}`;
      const dir = join(resolveDataSubDir('history'), projectId);
      mkdirSync(dir, { recursive: true });
      const localDate = '2026-12-27';
      const localMidnight = new Date(2026, 11, 27, 0, 30, 0);
      expect(formatLocalDate(localMidnight)).toBe(localDate);
      writeFileSync(
        join(dir, `${localDate}.jsonl`),
        JSON.stringify({
          ts: localMidnight.toISOString(),
          sessionId: 's-local',
          type: 'message',
          summary: '凌晨记录',
        }) + '\n',
        'utf8'
      );

      const groups = new ProjectHistoryStore(projectId).getGrouped();
      expect(groups).toHaveLength(1);
      expect(groups[0].dates).toEqual([localDate]);
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
      setUserDataDirOverride(previousOverride);
    }
  });
});
