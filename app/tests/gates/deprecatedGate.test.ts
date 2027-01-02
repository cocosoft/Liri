/**
 * `lint:deprecated` 自证（CD08/CD09，#2963）
 *
 * 覆盖：
 *   ① 真实仓库：存量基线 grandfather 后通过；
 *   ② 基线缺失 ⇒ exit 1（fail-closed，不得静默通过）；
 *   ③ 新 @deprecated 缺元数据 ⇒ exit 1 并点名；
 *   ④ 新 @deprecated 元数据齐全且未过期 ⇒ exit 0；
 *   ⑤ removeBy 已过期 ⇒ exit 1；
 *   ⑥ 中文显式废弃标记新出现缺元数据 ⇒ exit 1；
 *   ⑦ 存量基线内旧标记（无元数据）不误报 ⇒ exit 0。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(process.cwd(), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'lint-deprecated.ts');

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

function fixture(
  files: Record<string, string>,
  markers: Record<string, number> = {}
): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-lint-deprecated-'));
  temps.push(dir);
  mkdirSync(join(dir, 'app', 'src'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'infra', 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'packages', 'infra', 'src', 'index.ts'),
    'export {};\n'
  );
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(dir, ...relPath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const baseline = join(
    dir,
    '.trae',
    'architecture',
    'deprecated-marker-baseline.json'
  );
  mkdirSync(dirname(baseline), { recursive: true });
  writeFileSync(
    baseline,
    JSON.stringify({ version: 1, reason: 'fixture', markers }, null, 2)
  );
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

describe('lint:deprecated (CD08/CD09)', () => {
  it('真实仓库：存量基线 grandfather 后通过', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('通过');
  }, 15_000);

  it('基线缺失 ⇒ exit 1（fail-closed）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-lint-deprecated-'));
    temps.push(dir);
    mkdirSync(join(dir, 'app', 'src'), { recursive: true });
    mkdirSync(join(dir, 'packages', 'infra', 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'packages', 'infra', 'src', 'index.ts'),
      'export {};\n'
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('基线不存在');
  });

  it('负向对照：新 @deprecated 缺元数据 ⇒ exit 1 并点名', () => {
    const dir = fixture({
      'app/src/new.ts':
        'export function old() {}\n/** @deprecated use newFn */\nexport function oldFn() {}\n',
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('app/src/new.ts');
    expect(r.out).toContain('缺少 CD08 字段');
    expect(r.out).toContain('owner');
    expect(r.out).toContain('tracking');
  });

  it('合法形态：新 @deprecated 元数据齐全且未过期 ⇒ exit 0', () => {
    const dir = fixture({
      'app/src/new.ts':
        '/** @deprecated owner=@module/ai; replace=src/new.ts#newFn; removeBy=2099-12-31; tracking=#2963 */\nexport function oldFn() {}\n',
    });
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain('新增合规 1 处');
  });

  it('负向对照：removeBy 已过期 ⇒ exit 1', () => {
    const dir = fixture({
      'app/src/new.ts':
        '/** @deprecated owner=@module/ai; replace=src/new.ts#newFn; removeBy=2000-01-01; tracking=#2963 */\nexport function oldFn() {}\n',
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('已过期');
    expect(r.out).toContain('2000-01-01');
  });

  it('负向对照：新中文废弃标记缺元数据 ⇒ exit 1', () => {
    const dir = fixture({
      'app/src/old.ts': '// 已废弃：旧实现\nexport const old = 1;\n',
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('app/src/old.ts');
    expect(r.out).toContain('缺少 CD08 字段');
  });

  it('存量基线内旧标记（无元数据）不误报 ⇒ exit 0', () => {
    const line = '/** @deprecated old */';
    const dir = fixture(
      { 'app/src/old.ts': `${line}\nexport function oldFn() {}\n` },
      { [`app/src/old.ts|jsdoc|${line.trim()}`]: 1 }
    );
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain('存量豁免 1 处');
  });
});
