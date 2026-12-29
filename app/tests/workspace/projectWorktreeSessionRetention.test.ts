/**
 * Issue #132：清理工作树前校验未归档会话引用。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findActiveWorktreeSessionIds,
  findProjectWorktreeByPath,
  isSessionArchived,
  sessionReferencesWorktreePath,
} from '../../src/infrastructure/http/handlers/project-worktrees-handler';

describe('project worktree session retention helpers', () => {
  const worktreePath = 'C:\\Users\\me\\repo\\worktrees\\wt1';

  it('未归档且 workspacePath 指向工作树 ⇒ 阻塞', () => {
    const sessions = [
      { id: 's1', metadata: { workspacePath: worktreePath } },
      { id: 's2', metadata: { workspacePath: 'C:\\Other\\wt' } },
      {
        id: 's3',
        metadata: {
          archivedAt: '2026-01-01T00:00:00.000Z',
          workspacePath: worktreePath,
        },
      },
      {
        id: 's4',
        metadata: { workspacePath: worktreePath },
        archivedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    expect(findActiveWorktreeSessionIds(sessions, worktreePath)).toEqual([
      's1',
    ]);
  });

  it('归档判断：顶层或 metadata.archivedAt 非空', () => {
    expect(isSessionArchived({})).toBe(false);
    expect(isSessionArchived({ metadata: { archivedAt: '2026-01-01' } })).toBe(
      true
    );
    expect(isSessionArchived({ archivedAt: '2026-01-01' })).toBe(true);
    expect(isSessionArchived({ archivedAt: null })).toBe(false);
  });

  it('路径归一：斜杠/尾部分隔符/Windows 大小写', () => {
    const slashy = worktreePath.replace(/\\/g, '/') + '/';
    expect(
      sessionReferencesWorktreePath(
        { metadata: { workspacePath: slashy } },
        worktreePath
      )
    ).toBe(true);
    if (process.platform === 'win32') {
      expect(
        sessionReferencesWorktreePath(
          { metadata: { workspacePath: worktreePath.toLowerCase() } },
          worktreePath
        )
      ).toBe(true);
    }
    expect(
      sessionReferencesWorktreePath(
        { metadata: { workspacePath: '' } },
        worktreePath
      )
    ).toBe(false);
    expect(
      sessionReferencesWorktreePath(
        { metadata: { workspacePath: 123 } },
        worktreePath
      )
    ).toBe(false);
  });
});

describe('project worktree path ownership matcher（#1888）', () => {
  it('仅按规范路径匹配项目真实工作树；同 basename 伪路径不命中', () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-owner-'));
    try {
      const real = join(root, 'a', 'linked');
      const fake = join(root, 'b', 'linked');
      mkdirSync(real, { recursive: true });
      mkdirSync(fake, { recursive: true });
      const worktrees = [{ path: real, branch: 'feat' }];

      expect(findProjectWorktreeByPath(worktrees, real)?.path).toBe(real);
      expect(findProjectWorktreeByPath(worktrees, fake)).toBeUndefined();
      expect(findProjectWorktreeByPath(worktrees, '')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
