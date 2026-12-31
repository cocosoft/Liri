import { describe, expect, it } from 'bun:test';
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
      parseIntegrityScopeQuery(`?cwd=${encodeURIComponent(outside)}`, projectRoot)
    ).toEqual({ error: 'cwd 必须位于项目根目录内' });
  });

  it('POST repair 解析 includeProjectRoot 与 cwd，并校验类型/作用域', () => {
    expect(
      parseIntegrityRepairOptions(
        JSON.stringify({ includeProjectRoot: true, cwd: inside }),
        projectRoot
      )
    ).toEqual({ includeProjectRoot: true, cwd: inside });
    expect(
      parseIntegrityRepairOptions(
        JSON.stringify({ cwd: outside }),
        projectRoot
      )
    ).toEqual({ error: 'cwd 必须位于项目根目录内' });
    expect(
      parseIntegrityRepairOptions(
        JSON.stringify({ includeProjectRoot: 'yes' }),
        projectRoot
      )
    ).toEqual({ error: 'includeProjectRoot 必须是布尔值' });
  });
});
