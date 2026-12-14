/**
 * A5 profile 层叠配置测试
 *
 * 层级：默认 < profile（startup.<profile>.yaml）< startup.yaml < 环境变量（LIRI_PROFILE 选择 profile）。
 * v1 仅 modules/plugins 段；非法类型进入 parseErrors 并在 extractModuleEnablementConfig fail-fast。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'startup-profile-'));
const prevProjectDir = process.env.LIRI_PROJECT_DIR;
const prevProfile = process.env.LIRI_PROFILE;
process.env.LIRI_PROJECT_DIR = dir;

const { loadStartupConfig, extractModuleEnablementConfig } =
  await import('../../src/bootstrap/StartupYamlLoader.js');
const { ModuleEnablement } =
  await import('../../src/modules/moduleEnablement.js');

afterEach(() => {
  delete process.env.LIRI_PROFILE;
});

afterAll(() => {
  if (prevProjectDir === undefined) delete process.env.LIRI_PROJECT_DIR;
  else process.env.LIRI_PROJECT_DIR = prevProjectDir;
  if (prevProfile === undefined) delete process.env.LIRI_PROFILE;
  else process.env.LIRI_PROFILE = prevProfile;
  rmSync(dir, { recursive: true, force: true });
});

describe('A5 startup.yaml × profile 层叠合并', () => {
  it('profile 提供 modules/plugins；startup.yaml 字段级覆盖 profile', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'profile: dev\nmode: repl\nmodules:\n  disabled:\n    - mail\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.dev.yaml'),
      'modules:\n  disabled:\n    - docs\nplugins:\n  blacklist:\n    - bad-plugin\n',
      'utf8'
    );

    const result = loadStartupConfig();
    expect(result.parseErrors).toEqual([]);
    expect(result.config.profile).toBe('dev');
    // startup.yaml 的 modules.disabled 覆盖 profile 同字段
    expect(result.config.modules?.disabled).toEqual(['mail']);
    // startup.yaml 未提供的 plugins 字段保留 profile 值
    expect(result.config.plugins?.blacklist).toEqual(['bad-plugin']);
  });

  it('startup.yaml 未覆盖的 profile modules 字段保留（字段级层叠）', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'profile: dev\nmodules:\n  enabled:\n    - core\n    - infrastructure\n    - modules\n    - security\n    - permission\n    - sandbox\n    - error\n    - featureflags\n    - docs\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.dev.yaml'),
      'modules:\n  disabled:\n    - mail\n',
      'utf8'
    );

    const result = loadStartupConfig();
    expect(result.parseErrors).toEqual([]);
    expect(result.config.modules?.enabled).toContain('docs');
    expect(result.config.modules?.disabled).toEqual(['mail']);

    const enablement = ModuleEnablement.resolve(
      extractModuleEnablementConfig(result)
    );
    expect(enablement.isEnabled('docs')).toBe(true);
    expect(enablement.isEnabled('mail')).toBe(false);
  });

  it('环境变量 LIRI_PROFILE 优先于 startup.yaml 的 profile 字段', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'profile: dev\nmode: repl\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.dev.yaml'),
      'plugins:\n  blacklist:\n    - dev-plugin\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.staging.yaml'),
      'plugins:\n  blacklist:\n    - staging-plugin\n',
      'utf8'
    );

    const withDev = loadStartupConfig();
    expect(withDev.config.plugins?.blacklist).toEqual(['dev-plugin']);

    process.env.LIRI_PROFILE = 'staging';
    const withStaging = loadStartupConfig();
    expect(withStaging.parseErrors).toEqual([]);
    expect(withStaging.config.profile).toBe('staging');
    expect(withStaging.config.plugins?.blacklist).toEqual(['staging-plugin']);
  });

  it('profile 文件内 modules 类型非法 ⇒ parseErrors 记录且提取 fail-fast', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'profile: bad\nmode: repl\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.bad.yaml'),
      'modules:\n  disabled: not-an-array\n',
      'utf8'
    );

    const result = loadStartupConfig();
    expect(
      result.parseErrors.some(
        (e) => e.startsWith('modules.disabled') && e.includes('profile: bad')
      )
    ).toBe(true);
    expect(() => extractModuleEnablementConfig(result)).toThrow();
  });

  it('层叠后 enabled/disabled 冲突 ⇒ ModuleEnablement fail-fast', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'profile: p1\nmodules:\n  disabled:\n    - docs\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'startup.p1.yaml'),
      'modules:\n  enabled:\n    - core\n    - infrastructure\n    - modules\n    - security\n    - permission\n    - sandbox\n    - error\n    - featureflags\n    - docs\n',
      'utf8'
    );

    const result = loadStartupConfig();
    const cfg = extractModuleEnablementConfig(result);
    expect(() => ModuleEnablement.resolve(cfg)).toThrow();
  });

  it('profile 文件缺失 / 非法 profile 名 ⇒ parseErrors 且提取 fail-fast', () => {
    writeFileSync(join(dir, 'startup.yaml'), 'profile: missing\n', 'utf8');
    const missing = loadStartupConfig();
    expect(missing.parseErrors.some((e) => e.startsWith('profile'))).toBe(true);
    expect(() => extractModuleEnablementConfig(missing)).toThrow();

    writeFileSync(join(dir, 'startup.yaml'), 'profile: "../evil"\n', 'utf8');
    const illegal = loadStartupConfig();
    expect(illegal.parseErrors.some((e) => e.startsWith('profile'))).toBe(true);
    expect(() => extractModuleEnablementConfig(illegal)).toThrow();
  });
});
