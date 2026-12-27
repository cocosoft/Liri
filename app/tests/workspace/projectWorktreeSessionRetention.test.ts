/**
 * Issue #132：清理工作树前校验未归档会话引用。
 */
import { describe, expect, it } from 'bun:test';
import {
  findActiveWorktreeSessionIds,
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
