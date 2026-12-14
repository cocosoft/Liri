/**
 * A1 startup.yaml modules 段读取/校验单测
 *
 * 两条启动路径（内联 `bootT1Pipeline.bootstrapModuleSystem` 与管道 `BootPipelineIntegrator`）
 * 共用 `extractModuleEnablementConfig`：合法配置透传；非法类型 fail-fast（不让 mergeModules 静默忽略）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'module-enablement-'));
const prevProjectDir = process.env.LIRI_PROJECT_DIR;
process.env.LIRI_PROJECT_DIR = dir;

const { loadStartupConfig, extractModuleEnablementConfig } =
  await import('../../src/bootstrap/StartupYamlLoader.js');

afterAll(() => {
  if (prevProjectDir === undefined) delete process.env.LIRI_PROJECT_DIR;
  else process.env.LIRI_PROJECT_DIR = prevProjectDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('startup.yaml modules 启停配置提取（A1）', () => {
  it('合法 modules.disabled ⇒ 透传给 ModuleRegistry', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'modules:\n  disabled:\n    - docs\n',
      'utf8'
    );
    const result = loadStartupConfig();
    expect(result.parseErrors).toEqual([]);
    expect(extractModuleEnablementConfig(result)).toEqual({
      enabled: [],
      disabled: ['docs'],
    });
  });

  it('非法 modules.enabled 类型 ⇒ validateConfig 报错 + 提取 fail-fast', () => {
    writeFileSync(
      join(dir, 'startup.yaml'),
      'modules:\n  enabled: not-an-array\n',
      'utf8'
    );
    const result = loadStartupConfig();
    expect(
      result.parseErrors.some((e) => e.startsWith('modules.enabled'))
    ).toBe(true);
    let caught: unknown;
    try {
      extractModuleEnablementConfig(result);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe(
      'MODULE_ENABLEMENT_INVALID_CONFIG'
    );
  });

  it('未配置 modules 段 ⇒ undefined（默认全启用）', () => {
    writeFileSync(join(dir, 'startup.yaml'), 'mode: repl\n', 'utf8');
    const result = loadStartupConfig();
    expect(result.parseErrors).toEqual([]);
    expect(extractModuleEnablementConfig(result)).toBeUndefined();
  });
});
