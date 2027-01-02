/**
 * `lint:feature-flags` 自证（#2957）
 *
 * 覆盖：
 *   ① 真实仓库：存量基线收编后通过；
 *   ② 基线缺失 ⇒ exit 1；
 *   ③ 新增无消费方 flag ⇒ exit 1 并点名；
 *   ④ 新增有消费方 flag ⇒ exit 0；
 *   ⑤ 基线内无消费方旧 flag ⇒ exit 0（只拦增量）；
 *   ⑥ --update 缺 --reason ⇒ exit 2。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(process.cwd(), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'lint-feature-flags.ts');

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
  flagsBody: string,
  files: Record<string, string> = {},
  baselineFlags: string[] = [],
  extraFlagsSource = '',
  deadRegistry:
    | false
    | Record<
        string,
        string | { owner?: string; reason?: string; reviewBy?: string }
      > = {}
): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-lint-feature-flags-'));
  temps.push(dir);
  const flagsPath = join(
    dir,
    'packages',
    'kernel',
    'src',
    'core',
    'featureFlags.ts'
  );
  mkdirSync(dirname(flagsPath), { recursive: true });
  writeFileSync(
    flagsPath,
    `export const FEATURE_FLAGS = {\n${flagsBody}\n} as const;\n${extraFlagsSource}`
  );
  mkdirSync(join(dir, 'app', 'src'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'kernel', 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'packages', 'kernel', 'src', 'index.ts'),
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
    'feature-flag-consumer-baseline.json'
  );
  mkdirSync(dirname(baseline), { recursive: true });
  writeFileSync(
    baseline,
    JSON.stringify(
      { version: 1, reason: 'fixture', flags: baselineFlags },
      null,
      2
    )
  );
  if (deadRegistry !== false) {
    const entries = Object.fromEntries(
      Object.entries(deadRegistry).map(([name, value]) => [
        name,
        typeof value === 'string'
          ? { owner: 'fixture', reason: 'fixture', reviewBy: value }
          : {
              owner: 'fixture',
              reason: 'fixture',
              reviewBy: '2099-01-01',
              ...value,
            },
      ])
    );
    writeFileSync(
      join(dir, '.trae', 'architecture', 'feature-flag-dead-registry.json'),
      JSON.stringify({ version: 1, entries }, null, 2)
    );
  }
  return dir;
}

function run(
  projectDir?: string,
  extraArgs: string[] = []
): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...extraArgs], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...(projectDir ? { PYAPP_PROJECT_DIR: projectDir } : {}),
    },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('lint:feature-flags (FF-3 #2957)', () => {
  it('真实仓库：存量基线收编后通过', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain('通过');
  }, 15_000);

  it('基线缺失 ⇒ exit 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-lint-feature-flags-'));
    temps.push(dir);
    mkdirSync(join(dir, 'packages', 'kernel', 'src', 'core'), {
      recursive: true,
    });
    mkdirSync(join(dir, 'app', 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'packages', 'kernel', 'src', 'core', 'featureFlags.ts'),
      'export const FEATURE_FLAGS = {\n  DEMO_FLAG: false,\n} as const;\n'
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('基线不存在');
  });

  it('负向对照：新增无消费方 flag ⇒ exit 1 并点名', () => {
    const dir = fixture('  NEW_DEAD_FLAG: false,', {}, []);
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('NEW_DEAD_FLAG');
    expect(r.out).toContain('无消费方');
  });

  it('合法形态：新增有消费方 flag ⇒ exit 0', () => {
    const dir = fixture(
      '  NEW_USED_FLAG: false,',
      {
        'app/src/use.ts': "export const enabled = feature('NEW_USED_FLAG');\n",
      },
      []
    );
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain('新增合规 1');
  });

  it('存量基线内无消费方旧 flag（已登记 owner/到期）⇒ exit 0', () => {
    const dir = fixture('  OLD_DEAD_FLAG: false,', {}, ['OLD_DEAD_FLAG'], '', {
      OLD_DEAD_FLAG: '2099-01-01',
    });
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain('无消费方存量 1');
  });

  it('存量无消费方 flag 缺 owner/到期登记 ⇒ exit 1', () => {
    const dir = fixture(
      '  OLD_DEAD_FLAG: false,',
      {},
      ['OLD_DEAD_FLAG'],
      '',
      {}
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('缺少 owner/到期登记');
    expect(r.out).toContain('OLD_DEAD_FLAG');
  });

  it('存量无消费方 flag 登记已到期 ⇒ exit 1', () => {
    const dir = fixture('  OLD_DEAD_FLAG: false,', {}, ['OLD_DEAD_FLAG'], '', {
      OLD_DEAD_FLAG: '2000-01-01',
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('登记已到期');
    expect(r.out).toContain('reviewBy=2000-01-01');
  });

  it('登记文件不存在 ⇒ exit 1（fail-closed）', () => {
    const dir = fixture(
      '  OLD_DEAD_FLAG: false,',
      {},
      ['OLD_DEAD_FLAG'],
      '',
      false
    );
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.out).toContain('登记文件不存在');
  });

  it('动态工具映射：TOOL_FLAG_MAP 的目标视为有消费方 ⇒ exit 0', () => {
    const dir = fixture(
      '  TOOL_FLAG_TARGET: false,',
      {
        'app/src/use-tools.ts':
          "import { getToolFlag } from '@openliri/kernel';\nexport const used = getToolFlag('ENABLE_TOOL');\n",
      },
      [],
      "\nexport const TOOL_FLAG_MAP = {\n  ENABLE_TOOL: 'TOOL_FLAG_TARGET',\n};\n"
    );
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.out).toContain('新增合规 1');
  });

  it('--update 缺 --reason ⇒ exit 2', () => {
    const dir = fixture('  OLD_DEAD_FLAG: false,', {}, ['OLD_DEAD_FLAG']);
    const r = run(dir, ['--update']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('--reason');
  });
});
