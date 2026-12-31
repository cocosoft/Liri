import { describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseIntegrityRepairOptions,
  parseIntegrityScopeQuery,
} from '../../src/infrastructure/http/handlers/sandbox-handlers';

const projectRoot = resolve(join(tmpdir(), 'liri-integrity-scope-repo'));
const inside = join(projectRoot, '.agents', 'worktrees', 'wt');
const outside = resolve(join(tmpdir(), 'liri-integrity-scope-other'));

describe('sandbox integrity session scope', () => {
  it('GET 解析 cwd 与 scan，并拒绝 projectRoot 之外的 cwd', () => {
    const parsed = parseIntegrityScopeQuery(
      `?cwd=${encodeURIComponent(inside)}&scan=1`,
      projectRoot
    );
    expect(parsed).toEqual({ cwd: inside, scan: true });
    expect(
      parseIntegrityScopeQuery(
        `?cwd=${encodeURIComponent(outside)}`,
        projectRoot
      )
    ).toEqual({ error: 'cwd 必须位于项目根目录内' });
  });

  it('cwd 默认开启子孙扫描；相对路径按 projectRoot 解析', () => {
    expect(
      parseIntegrityScopeQuery(
        `?cwd=${encodeURIComponent(inside)}`,
        projectRoot
      )
    ).toMatchObject({ scan: true });
    const relativeParsed = parseIntegrityScopeQuery(
      '?cwd=.agents/worktrees/wt',
      projectRoot
    );
    expect('error' in relativeParsed).toBe(false);
    if (!('error' in relativeParsed)) {
      expect(relativeParsed.scan).toBe(true);
      expect(relativeParsed.cwd?.toLowerCase()).toContain(
        'worktrees'
      );
    }
    expect(
      parseIntegrityScopeQuery(
        `?cwd=${encodeURIComponent(inside)}&scan=0`,
        projectRoot
      )
    ).toMatchObject({ scan: false });
  });

  it('拒绝通过 symlink/junction 逃出 projectRoot 的 cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-integrity-realpath-'));
    try {
      const repo = join(root, 'repo');
      const outside = join(root, 'outside');
      mkdirSync(repo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const link = join(repo, 'link-out');
      try {
        symlinkSync(
          outside,
          link,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
      } catch {
        // 无权限创建 junction/symlink 的平台跳过该用例（生产仍需 realpath 校验）
        return;
      }
      expect(parseIntegrityScopeQuery(`?cwd=${encodeURIComponent(link)}`, repo)).toEqual({
        error: 'cwd 必须位于项目根目录内',
      });
      expect(
        parseIntegrityRepairOptions(JSON.stringify({ cwd: link }), repo)
      ).toEqual({ error: 'cwd 必须位于项目根目录内' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('POST repair 解析 includeProjectRoot 与 cwd，并校验类型/作用域', () => {
    expect(
      parseIntegrityRepairOptions(
        JSON.stringify({ includeProjectRoot: true, cwd: inside }),
        projectRoot
      )
    ).toEqual({ includeProjectRoot: true, cwd: inside });
    expect(
      parseIntegrityRepairOptions(JSON.stringify({ cwd: outside }), projectRoot)
    ).toEqual({ error: 'cwd 必须位于项目根目录内' });
    expect(
      parseIntegrityRepairOptions(
        JSON.stringify({ includeProjectRoot: 'yes' }),
        projectRoot
      )
    ).toEqual({ error: 'includeProjectRoot 必须是布尔值' });
  });
});
