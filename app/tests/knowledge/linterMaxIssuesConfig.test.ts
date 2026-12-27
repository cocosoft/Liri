/**
 * Issue #284：linter.maxIssues 配置限制返回 issues 数量。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeLinter } from '@openliri/knowledge/KnowledgeLinter';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-linter-max-issues-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(root, 'a.md'), 'no title content', 'utf-8');
  writeFileSync(join(root, 'b.md'), 'no title content two', 'utf-8');
  writeFileSync(
    join(home, 'config', 'knowledge.json'),
    JSON.stringify({ linter: { maxIssues: 1 } }),
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLinter maxIssues 配置', () => {
  it('配置 maxIssues=1 时 issues 截断为 1，summary 保留完整统计；移除配置恢复默认', async () => {
    const result = await new KnowledgeLinter().lintAll();
    expect(result.issues.length).toBe(1);
    expect(result.summary.totalIssues).toBeGreaterThanOrEqual(2);

    unlinkSync(join(home, 'config', 'knowledge.json'));
    const full = await new KnowledgeLinter().lintAll();
    expect(full.issues.length).toBeGreaterThanOrEqual(2);
  });
});
