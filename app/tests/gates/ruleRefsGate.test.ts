/**
 * `doc-drift rules` 自证（#2966 / DG10）：
 * - 真实仓库：AGENTS 引用的规则文件全部存在且被 Git 跟踪，规则计数一致；
 * - 夹具负向：引用缺失规则 / 规则未被 Git 跟踪 / 规则总数不一致 / 非 git 目录 均 exit 1。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(process.cwd(), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'doc-drift', 'check.ts');

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) {
    try {
      rmSync(t, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function git(dir: string, args: string[]): void {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

function fixture(
  files: Record<string, string>,
  trackedPaths?: string[]
): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-doc-rules-'));
  temps.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(dir, ...relPath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(dir, ['init', '-q']);
  const paths = trackedPaths ?? Object.keys(files);
  if (paths.length > 0) {
    git(dir, ['add', '--', ...paths]);
  }
  return dir;
}

function run(projectDir?: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, 'rules'], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...(projectDir ? { DOC_DRIFT_REPO_ROOT: projectDir } : {}),
    },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const validAgents = [
  '# AGENTS',
  '',
  '- [foo](.trae/rules/foo.md)',
  '',
  '规则文件总数**：1 个',
  '',
].join('\n');

const validRule = '# foo\n\nrule body\n';

describe('doc-drift rules（#2966 规则引用与跟踪守卫）', () => {
  it('真实仓库：AGENTS 规则引用全部存在且被 Git 跟踪，计数一致 → exit 0', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('AGENTS 规则引用检查通过');
  });

  it('负向：AGENTS 引用的规则文件不存在 → exit 1', () => {
    const dir = fixture(
      {
        'AGENTS.md': [
          '# AGENTS',
          '',
          '- [missing](.trae/rules/missing.md)',
          '',
          '规则文件总数**：1 个',
          '',
        ].join('\n'),
        '.trae/rules/foo.md': validRule,
      },
      ['AGENTS.md', '.trae/rules/foo.md']
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('.trae/rules/missing.md');
    expect(r.out).toContain('不存在');
  });

  it('负向：AGENTS 引用的规则文件未被 Git 跟踪 → exit 1', () => {
    const dir = fixture(
      {
        'AGENTS.md': validAgents,
        '.trae/rules/foo.md': validRule,
      },
      ['AGENTS.md']
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('.trae/rules/foo.md');
    expect(r.out).toContain('未被 Git 跟踪');
  });

  it('负向：AGENTS 声明的规则总数与实际不一致 → exit 1', () => {
    const dir = fixture({
      'AGENTS.md': validAgents.replace('：1 个', '：2 个'),
      '.trae/rules/foo.md': validRule,
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('规则文件总数');
    expect(r.out).toContain('实际');
  });

  it('负向：非 git 目录 → exit 1（fail-closed）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-doc-rules-'));
    temps.push(dir);
    writeFileSync(join(dir, 'AGENTS.md'), validAgents);
    mkdirSync(join(dir, '.trae', 'rules'), { recursive: true });
    writeFileSync(join(dir, '.trae', 'rules', 'foo.md'), validRule);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('无法执行 git ls-files');
  });
});
