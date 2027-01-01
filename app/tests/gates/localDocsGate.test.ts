/**
 * `lint:local-docs` 自证（#2959 / DG04）
 *
 * 覆盖：
 *   ① 真实仓库：dev_docs/output/.screenshots 无跟踪 ⇒ exit 0；
 *   ② 临时 git 仓库中 `dev_docs/x.md` 被 add/跟踪 ⇒ exit 1 并点名；
 *   ③ 非 git 目录 / git 不可用 ⇒ exit 1（fail-closed）；
 *   ④ `output/x.json` 被跟踪 ⇒ exit 1。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(process.cwd(), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'lint-local-docs.ts');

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
  const r = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf-8',
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-lint-local-docs-'));
  temps.push(dir);
  mkdirSync(join(dir, 'app', 'src'), { recursive: true });
  writeFileSync(join(dir, 'app', 'src', 'index.ts'), 'export {};\n');
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(dir, ...relPath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(dir, ['init', '-q']);
  return dir;
}

function run(projectDir?: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...(projectDir ? { PYAPP_PROJECT_DIR: projectDir } : {}),
    },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('lint:local-docs (DG04 #2959)', () => {
  it('真实仓库：本地资料目录无跟踪 ⇒ exit 0', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('通过');
  });

  it('负向对照：dev_docs 文件被 Git 跟踪 ⇒ exit 1 并点名', () => {
    const dir = fixture({ 'dev_docs/local.md': '# local\n' });
    git(dir, ['add', '-f', 'dev_docs/local.md']);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('dev_docs/local.md');
    expect(r.out).toContain('被 Git 跟踪');
  });

  it('负向对照：output 文件被 Git 跟踪 ⇒ exit 1', () => {
    const dir = fixture({ 'output/result.json': '{}\n' });
    git(dir, ['add', '-f', 'output/result.json']);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('output/result.json');
  });

  it('非 git 目录 ⇒ exit 1（fail-closed）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-lint-local-docs-'));
    temps.push(dir);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('无法执行 git ls-files');
  });
});
