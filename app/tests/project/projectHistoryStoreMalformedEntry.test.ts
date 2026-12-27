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
    `history-malformed-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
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

describe('ProjectHistoryStore — 坏条目不导致历史接口崩溃', () => {
  it('过滤结构非法条目并让 getGrouped 正常返回合法条目', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      const projectId = `p-history-malformed-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const dir = join(resolveDataSubDir('history'), projectId);
      mkdirSync(dir, { recursive: true });
      const valid = {
        ts: '2026-12-27T12:00:00.000Z',
        sessionId: 's1',
        type: 'message',
        summary: 'ok',
      };
      writeFileSync(
        join(dir, '2026-12-27.jsonl'),
        [
          '{}',
          'not-json',
          JSON.stringify({
            ts: 123,
            sessionId: 's1',
            type: 'message',
            summary: 'bad',
          }),
          JSON.stringify({
            ts: '2026-12-27T12:00:00.000Z',
            sessionId: 's1',
            type: 'bogus',
            summary: 'badtype',
          }),
          JSON.stringify(valid),
        ].join('\n') + '\n',
        'utf8'
      );

      const store = createProjectHistoryStore(projectId);
      expect(store.read().map((e) => e.summary)).toEqual(['ok']);
      const groups = store.getGrouped();
      expect(groups).toHaveLength(1);
      expect(groups[0].sessionId).toBe('s1');
      expect(groups[0].items.map((e) => e.summary)).toEqual(['ok']);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
