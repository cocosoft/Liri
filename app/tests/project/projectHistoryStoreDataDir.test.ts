import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'fs';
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
    `history-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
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

describe('ProjectHistoryStore — 运行期数据目录 override 变化', () => {
  it('切换 override 后历史写入跟随当前 resolveDataSubDir(history)', () => {
    const projectId = `p-history-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const homeA = makeHome();
    const homeB = makeHome();
    const store = createProjectHistoryStore(projectId);

    try {
      setUserDataDirOverride(homeA);
      store.append({
        sessionId: 's-1',
        type: 'message',
        summary: 'A',
      });
      const dirA = join(resolveDataSubDir('history'), projectId);
      expect(existsSync(dirA)).toBe(true);
      expect(
        readdirSync(dirA).filter((f) => f.endsWith('.jsonl'))
      ).toHaveLength(1);

      setUserDataDirOverride(homeB);
      store.append({
        sessionId: 's-1',
        type: 'message',
        summary: 'B',
      });
      const dirB = join(resolveDataSubDir('history'), projectId);
      expect(existsSync(dirB)).toBe(true);
      expect(
        readdirSync(dirB).filter((f) => f.endsWith('.jsonl'))
      ).toHaveLength(1);
      const entries = store.read();
      expect(entries).toHaveLength(1);
      expect(entries[0].summary).toBe('B');
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
