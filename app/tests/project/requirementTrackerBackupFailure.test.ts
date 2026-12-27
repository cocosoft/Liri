import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const projectsRoot = join(
  tmpdir(),
  `req-backup-failure-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(projectsRoot, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('RequirementTracker — 损坏文件备份失败保护', () => {
  it('备份失败时抛错且不覆盖损坏原文件', () => {
    const pid = `p-req-backup-fail-${Date.now()}`;
    const dir = join(projectsRoot, pid);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'requirements.json');
    writeFileSync(filePath, 'not-json', 'utf8');
    const fixedNow = 1766800000000;
    mkdirSync(`${filePath}.corrupt-${fixedNow}.bak`, { recursive: true });

    const nowSpy = spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const tracker = new RequirementTracker(pid, projectsRoot);
      expect(() =>
        tracker.register({ type: 'goal', content: '新需求内容' })
      ).toThrow();
      expect(readFileSync(filePath, 'utf8')).toBe('not-json');
    } finally {
      nowSpy.mockRestore();
    }
  });
});
