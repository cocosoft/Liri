/**
 * CFG-6：`lint:env-access` 直接 `process.env` 读取棘轮门禁（2027-01-02）。
 *
 * 断言：注释内 process.env 不算；新增文件 / 增量读取阻断；存量基线只减不增；
 *       allowlist 路径按规则豁免；分类盘点完整（无未分类）；真实脚本负向自证 exit 1。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_ENV_ACCESS_ALLOWLIST,
  buildEnvAccessBaseline,
  classifyEnvAccessPath,
  countEnvAccessesPerFile,
  evaluateEnvAccess,
  findDeadLegacyFlagReferences,
  collectConfigManagerEnvLiteralKeys,
  isPlatformEnvKey,
  type EnvAccessBaseline,
} from '../../../scripts/envAccessCore.js';

const scriptsDir = resolve(import.meta.dir, '../../../scripts');

function runGate(fixtureRoot: string, baselinePath: string) {
  const r = spawnSync(
    process.execPath,
    ['run', join(scriptsDir, 'lint-env-access.ts')],
    {
      cwd: fixtureRoot,
      env: {
        ...process.env,
        ENV_ACCESS_REPO_ROOT: fixtureRoot,
        ENV_ACCESS_BASELINE: baselinePath,
      },
      encoding: 'utf-8',
      timeout: 120_000,
    }
  );
  return {
    code: r.status ?? -1,
    output: `${r.stdout ?? ''}\n${r.stderr ?? ''}`,
  };
}

let tempRoot = '';
beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'env-access-gate-'));
});
afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe('lint:env-access 核心（CFG-6）', () => {
  test('扫描 process.env / process["env"]，忽略注释与测试外的普通字符串', () => {
    const counts = countEnvAccessesPerFile([
      {
        file: 'app/src/business/foo.ts',
        text: [
          '// process.env.IN_COMMENT',
          '/* process.env.IN_BLOCK */',
          'export const a = process.env.FOO;',
          "export const b = process.env['BAR'];",
          "export const c = process['env'].BAZ;",
          "export const d = 'process.env.IN_STRING';",
          'export const e = process.environment;',
        ].join('\n'),
      },
    ]);
    expect(counts).toEqual({ 'app/src/business/foo.ts': 3 });
  });

  test('CFG-3 死别名负向守卫：代码重新出现旧别名/旧环境变量名即命中（注释不算）', () => {
    const hits = findDeadLegacyFlagReferences([
      {
        file: 'app/src/x.ts',
        text: [
          '// PERMISSION_CHECKS 注释历史',
          "export const a = feature('PERMISSION_CHECKS');",
          "export const b = process.env['FEATURE_SANDBOX'];",
          'export const c = 1;',
        ].join('\n'),
      },
    ]);
    expect(hits.map((h) => h.token).sort()).toEqual([
      'FEATURE_SANDBOX',
      'PERMISSION_CHECKS',
    ]);
  });

  test('分类盘点：已知基础设施路径与环境类型显式归类', () => {
    expect(
      classifyEnvAccessPath('packages/infra/src/environment/paths.ts')
    ).toEqual({
      category: 'paths',
      owner: 'infra',
    });
    expect(
      classifyEnvAccessPath(
        'packages/infra/src/config/runtimeConfigRegistry.ts'
      ).category
    ).toBe('config-infra');
    expect(classifyEnvAccessPath('app/src/entrypoints/main.ts').category).toBe(
      'bootstrap'
    );
    expect(
      classifyEnvAccessPath('app/src/ai/embedding/EmbeddingManager.ts').category
    ).toBe('business');
    expect(DEFAULT_ENV_ACCESS_ALLOWLIST.length).toBeGreaterThan(0);
    for (const rule of DEFAULT_ENV_ACCESS_ALLOWLIST) {
      expect(rule.pathPrefix.trim().length).toBeGreaterThan(0);
      expect(rule.reason.trim().length).toBeGreaterThan(0);
    }
  });

  test('棘轮：新增文件/增量阻断，缩减提示，allowlist 跳过', () => {
    const baseline: EnvAccessBaseline = {
      version: 1,
      note: 'test',
      allowlist: [
        { pathPrefix: 'packages/infra/src/environment/', reason: '路径核心' },
      ],
      files: { 'app/src/a.ts': 1 },
      inventory: { 'app/src/a.ts': { category: 'business', owner: 'app' } },
      configManagerEnvKeys: {},
    };
    const ok = evaluateEnvAccess({ 'app/src/a.ts': 1 }, baseline);
    expect(ok.violations).toEqual([]);
    expect(ok.shrinkable).toEqual([]);

    const bad = evaluateEnvAccess(
      {
        'app/src/a.ts': 2,
        'app/src/new.ts': 1,
        'packages/infra/src/environment/paths.ts': 99,
      },
      baseline
    );
    expect(bad.violations.some((v) => v.includes('app/src/a.ts'))).toBe(true);
    expect(bad.violations.some((v) => v.includes('app/src/new.ts'))).toBe(true);
    expect(bad.violations.some((v) => v.includes('environment/paths.ts'))).toBe(
      false
    );
    expect(bad.allowlisted).toContain(
      'packages/infra/src/environment/paths.ts'
    );

    const shrunk = evaluateEnvAccess({}, baseline);
    expect(shrunk.violations).toEqual([]);
    expect(shrunk.shrinkable).toContain('app/src/a.ts');
  });

  test('CFG-1/6 configManager.env 字面量 key：未登记新 key 阻断，已登记/基线 key 放行', () => {
    const baseline: EnvAccessBaseline = {
      version: 1,
      allowlist: [],
      files: {},
      inventory: {},
      configManagerEnvKeys: { LEGACY_KEY: 2 },
    };
    const registered = new Set(['EMBEDDING_CIRCUIT_COOLDOWN_MS']);
    const ok = evaluateEnvAccess({}, baseline, registered, {
      LEGACY_KEY: 2,
      EMBEDDING_CIRCUIT_COOLDOWN_MS: 1,
    });
    expect(ok.violations).toEqual([]);
    const bad = evaluateEnvAccess({}, baseline, registered, {
      LEGACY_KEY: 2,
      BRAND_NEW_KEY: 1,
    });
    expect(bad.violations.some((v) => v.includes('BRAND_NEW_KEY'))).toBe(true);
  });

  test('configManager.env 字面量 key 扫描：忽略动态 key 与注释', () => {
    const keys = collectConfigManagerEnvLiteralKeys([
      {
        file: 'app/src/x.ts',
        text: [
          "// configManager.env('IN_COMMENT')",
          "const a = configManager.env('REAL_KEY', '');",
          'const b = configManager.env(`DYNAMIC_${suffix}`);',
          'const c = configManager.env(someVar);',
          "const d = configManager.env('REAL_KEY');",
        ].join('\n'),
      },
    ]);
    expect(keys).toEqual({ REAL_KEY: 2 });
  });

  test('CFG-1/6 平台 env：标准 OS/终端 key 不需注册表、不进基线；Liri 配置 key 仍需登记', () => {
    expect(isPlatformEnvKey('NODE_ENV')).toBe(true);
    expect(isPlatformEnvKey('Path')).toBe(true);
    expect(isPlatformEnvKey('ProgramFiles(x86)')).toBe(true);
    expect(isPlatformEnvKey('LIRI_NEW_KEY')).toBe(false);
    const baseline: EnvAccessBaseline = {
      version: 1,
      allowlist: [],
      files: {},
      inventory: {},
      configManagerEnvKeys: {},
    };
    const ok = evaluateEnvAccess({}, baseline, new Set(), {
      NODE_ENV: 2,
      TERM_PROGRAM: 1,
      'ProgramFiles(x86)': 1,
    });
    expect(ok.violations).toEqual([]);
    const built = buildEnvAccessBaseline(
      {},
      [],
      'test-reason',
      { TERM_PROGRAM: 1, LIRI_NEW_KEY: 1 }
    );
    expect(built.configManagerEnvKeys).toEqual({ LIRI_NEW_KEY: 1 });
    const bad = evaluateEnvAccess({}, baseline, new Set(), {
      LIRI_NEW_KEY: 1,
      TMUX: 1,
    });
    expect(bad.violations.some((v) => v.includes('LIRI_NEW_KEY'))).toBe(true);
    expect(bad.violations.some((v) => v.includes('TMUX'))).toBe(false);
  });

  test('基线缺失分类/owner ⇒ 校验失败（无未分类）', () => {
    const baseline: EnvAccessBaseline = {
      version: 1,
      allowlist: [],
      files: { 'app/src/a.ts': 1 },
      inventory: {},
      configManagerEnvKeys: {},
    };
    const r = evaluateEnvAccess({ 'app/src/a.ts': 1 }, baseline);
    expect(r.violations.some((v) => v.includes('未分类'))).toBe(true);
  });

  test('buildEnvAccessBaseline 自动生成分类盘点（无未分类）', () => {
    const baseline = buildEnvAccessBaseline(
      {
        'app/src/ai/foo.ts': 2,
        'packages/infra/src/environment/paths.ts': 5,
      },
      DEFAULT_ENV_ACCESS_ALLOWLIST,
      'test-reason',
      { LEGACY_KEY: 1 }
    );
    expect(baseline.files['app/src/ai/foo.ts']).toBe(2);
    expect(
      baseline.files['packages/infra/src/environment/paths.ts']
    ).toBeUndefined();
    expect(baseline.inventory['app/src/ai/foo.ts']).toEqual({
      category: 'business',
      owner: 'ai',
    });
    expect(baseline.reason).toBe('test-reason');
    expect(baseline.configManagerEnvKeys).toEqual({ LEGACY_KEY: 1 });
  });

  test('真实脚本负向自证：未报备新增 process.env 读取 ⇒ exit 1', () => {
    const root = join(tempRoot, 'fixture-bad');
    mkdirSync(join(root, 'app', 'src'), { recursive: true });
    writeFileSync(
      join(root, 'app', 'src', 'probe.ts'),
      'export const v = process.env.SECRET_FLAG;\n'
    );
    const baselinePath = join(root, 'baseline.json');
    writeFileSync(
      baselinePath,
      JSON.stringify({
        version: 1,
        allowlist: [],
        files: {},
        inventory: {},
        configManagerEnvKeys: {},
      })
    );
    const r = runGate(root, baselinePath);
    expect(r.code).toBe(1);
    expect(r.output).toContain('process.env');
  });

  test('真实脚本正向对照：baseline 已登记 ⇒ exit 0', () => {
    const root = join(tempRoot, 'fixture-ok');
    mkdirSync(join(root, 'app', 'src'), { recursive: true });
    writeFileSync(
      join(root, 'app', 'src', 'probe.ts'),
      '// process.env.IN_COMMENT\nexport const v = process.env.SECRET_FLAG;\n'
    );
    const baselinePath = join(root, 'baseline.json');
    writeFileSync(
      baselinePath,
      JSON.stringify({
        version: 1,
        allowlist: [],
        files: { 'app/src/probe.ts': 1 },
        inventory: {
          'app/src/probe.ts': { category: 'business', owner: 'app' },
        },
        configManagerEnvKeys: {},
      })
    );
    const r = runGate(root, baselinePath);
    expect(r.code).toBe(0);
  });

  test('真实脚本负向自证：configManager.env 新增未登记字面量 key ⇒ exit 1', () => {
    const root = join(tempRoot, 'fixture-config-key');
    mkdirSync(join(root, 'app', 'src'), { recursive: true });
    writeFileSync(
      join(root, 'app', 'src', 'probe.ts'),
      "import { configManager } from '@openliri/infra/config';\nexport const v = configManager.env('BRAND_NEW_UNREGISTERED_KEY');\n"
    );
    const baselinePath = join(root, 'baseline.json');
    writeFileSync(
      baselinePath,
      JSON.stringify({
        version: 1,
        allowlist: [],
        files: {},
        inventory: {},
        configManagerEnvKeys: {},
      })
    );
    const r = runGate(root, baselinePath);
    expect(r.code).toBe(1);
    expect(r.output).toContain('BRAND_NEW_UNREGISTERED_KEY');
  });
});
