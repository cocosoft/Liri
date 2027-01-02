import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir, homedir } from 'os';
import {
  setUserDataDirOverride,
  getUserDataDirOverride,
  resolvePyappHome,
  resolveProjectRoot,
  resolveProjectFilePath,
  resolveDataDir,
  resolveDocsDir,
  resolveConfigDir,
  resolveDbPath,
  resolveSessionsDir,
  resolveMemoryDir,
  resolveCacheDir,
  resolveLogsDir,
  resolveArtifactsDir,
  resolveUserConfigPath,
  resolveUserSettingsPath,
  resolveSoulPath,
  resolveDataSubDir,
  resolveDefaultProjectWorkspaceRoot,
  resolveUserPromptsDir,
  resolveProjectPromptsDir,
  resolveMcpGlobalConfigPath,
  resolveMcpUserConfigPath,
  resolveMcpProjectConfigPath,
  resolvePluginDataDir,
  resolveExtensionFeedbackDir,
  resolveAppLogPath,
  resolveStartupErrorLogPath,
  resolveGlobalMemoryDir,
  resolveFeatureFlagsPath,
  resolveDiagnosticsDir,
  resolveQuickNotesDir,
  resolveOutputNotebooksDir,
  resolveProvidersConfigPath,
  resolveModelsConfigPath,
  resolvePricingConfigPath,
  resolveUserAgentsDir,
  resolveUserProfilesDir,
  resolveUserBundlesDir,
  resolveUserExportsDir,
  resolveUserCredentialsDir,
  resolveBuiltinSkillsDir,
  resolvePdfPagesTempDir,
  resolveSessionsPidDir,
  resolveSessionMemoriesDir,
  resolveCacheSubDir,
  resolveOutputTracesDir,
  resolveOutputImagesDir,
  resolveTraceViewerOutputPath,
  getProjectWorkspaceEnvOverride,
  ensureDir,
  ensureDataDirectories,
  LIRI_HOME,
  PROJECT_ROOT,
} from '@openliri/infra/environment';

describe('setUserDataDirOverride / getUserDataDirOverride', () => {
  afterEach(() => {
    setUserDataDirOverride(null);
  });

  it('should default to null', () => {
    expect(getUserDataDirOverride()).toBeNull();
  });

  it('should set and get override value', () => {
    setUserDataDirOverride('/custom/path');
    expect(getUserDataDirOverride()).toBe('/custom/path');
  });

  it('should reset to null when set to null', () => {
    setUserDataDirOverride('/custom/path');
    setUserDataDirOverride(null);
    expect(getUserDataDirOverride()).toBeNull();
  });
});

describe('resolvePyappHome', () => {
  it('should use override when set', () => {
    setUserDataDirOverride('/override/path');
    const result = resolvePyappHome({});
    expect(result).toContain('override');
    expect(result).toContain('path');
    setUserDataDirOverride(null);
  });

  it('should use LIRI_HOME env var', () => {
    const result = resolvePyappHome({ LIRI_HOME: '/env/pyapp' });
    expect(result).toContain('env');
    expect(result).toContain('pyapp');
  });

  it('should resolve to an absolute path', () => {
    const result = resolvePyappHome({});
    expect(result).toBeTruthy();
    expect(typeof result).toBe('string');
  });
});

describe('resolveProjectRoot', () => {
  it('should use LIRI_PROJECT_DIR env var', () => {
    const result = resolveProjectRoot({ LIRI_PROJECT_DIR: '/project/path' });
    expect(result).toContain('project');
    expect(result).toContain('path');
  });

  it('should resolve to a non-empty string', () => {
    const result = resolveProjectRoot({});
    expect(result).toBeTruthy();
    expect(typeof result).toBe('string');
  });
});

describe('resolveProjectFilePath', () => {
  const env = { LIRI_PROJECT_DIR: '/test/project' };

  it('should resolve fixed files under the project root', () => {
    const result = resolveProjectFilePath('package.json', env);
    expect(result).toContain('project');
    expect(result).toContain('package.json');
  });

  it('should reject paths escaping the project root', () => {
    expect(() => resolveProjectFilePath('../escape', env)).toThrow();
  });
});

describe('resolveDataDir', () => {
  it('should use LIRI_DATA_DIR env var', () => {
    const result = resolveDataDir({ LIRI_DATA_DIR: '/data/path' });
    expect(result).toContain('data');
    expect(result).toContain('path');
  });

  it('should include app/data in path', () => {
    const result = resolveDataDir({
      LIRI_PROJECT_DIR: '/test/project',
    });
    expect(result).toContain('app');
    expect(result).toContain('data');
  });
});

describe('path resolvers', () => {
  const testEnv = { LIRI_PROJECT_DIR: '/test/project' };

  it('should resolve docs dir under project/app/docs', () => {
    const result = resolveDocsDir(testEnv);
    expect(result).toContain('app');
    expect(result).toContain('docs');
  });

  it('should resolve config dir', () => {
    const result = resolveConfigDir(testEnv);
    expect(result).toContain('config');
  });

  it('should resolve db path', () => {
    const result = resolveDbPath(testEnv);
    expect(result).toContain('app.db');
  });

  it('should resolve sessions dir', () => {
    const result = resolveSessionsDir(testEnv);
    expect(result).toContain('sessions');
  });

  it('should resolve memory dir', () => {
    const result = resolveMemoryDir(testEnv);
    expect(result).toContain('memory');
  });

  it('should resolve cache dir', () => {
    const result = resolveCacheDir(testEnv);
    expect(result).toContain('cache');
  });

  it('should resolve logs dir', () => {
    const result = resolveLogsDir(testEnv);
    expect(result).toContain('logs');
  });

  it('should resolve artifacts dir', () => {
    const result = resolveArtifactsDir(testEnv);
    expect(result).toContain('artifacts');
  });
});

describe('user path resolvers', () => {
  it('should resolve user prompts dir', () => {
    const result = resolveUserPromptsDir({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('prompts');
  });

  it('should resolve project prompts dir', () => {
    const result = resolveProjectPromptsDir({
      LIRI_PROJECT_DIR: '/test/project',
    });
    expect(result).toContain('.liri');
    expect(result).toContain('prompts');
  });

  it('should resolve MCP global config path', () => {
    const result = resolveMcpGlobalConfigPath({
      LIRI_HOME: '/home/user/.pyapp',
    });
    expect(result).toContain('pyapp');
    expect(result).toContain('mcp.json');
  });

  it('should resolve MCP user config path', () => {
    const result = resolveMcpUserConfigPath({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('user');
    expect(result).toContain('mcp.json');
  });

  it('should resolve MCP project config path', () => {
    const result = resolveMcpProjectConfigPath({
      LIRI_PROJECT_DIR: '/test/project',
    });
    expect(result).toContain('.mcp.json');
  });

  it('should resolve plugin data dir', () => {
    const result = resolvePluginDataDir({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('plugin-data');
  });

  it('should resolve extension feedback dir', () => {
    const result = resolveExtensionFeedbackDir({
      LIRI_HOME: '/home/user/.pyapp',
    });
    expect(result).toContain('pyapp');
    expect(result).toContain('extension-feedback');
  });

  it('should resolve app log path', () => {
    const result = resolveAppLogPath({ LIRI_DATA_DIR: '/data/path' });
    expect(result).toContain('logs');
    expect(result).toContain('app.log');
  });

  it('should resolve startup error log path', () => {
    const result = resolveStartupErrorLogPath({ LIRI_DATA_DIR: '/data/path' });
    expect(result).toContain('logs');
    expect(result).toContain('startup-error.log');
  });

  it('should resolve provider/model/pricing config paths', () => {
    const env = { LIRI_HOME: '/home/user/.pyapp' };
    expect(resolveProvidersConfigPath(env)).toContain('providers.yaml');
    expect(resolveModelsConfigPath(env)).toContain('models.yaml');
    expect(resolvePricingConfigPath(env)).toContain('pricing.yaml');
  });

  it('should resolve user agents and profiles dirs', () => {
    const env = { LIRI_HOME: '/home/user/.pyapp' };
    expect(resolveUserAgentsDir(env)).toContain('agents');
    expect(resolveUserProfilesDir(env)).toContain('profiles');
    expect(resolveUserBundlesDir(env)).toContain('bundles');
    expect(resolveUserExportsDir(env)).toContain('exports');
    expect(resolveUserCredentialsDir(env)).toContain('credentials');
  });

  it('should resolve builtin skills and pdf temp dirs', () => {
    expect(
      resolveBuiltinSkillsDir({ LIRI_PROJECT_DIR: '/test/project' })
    ).toContain('builtin');
    expect(
      resolvePdfPagesTempDir({ LIRI_HOME: '/home/user/.pyapp' })
    ).toContain('pdf-pages');
    const dataEnv = { LIRI_DATA_DIR: '/data/path' };
    expect(resolveSessionsPidDir(dataEnv)).toContain('pid');
    expect(resolveSessionMemoriesDir(dataEnv)).toContain('sessions');
    expect(resolveCacheSubDir('vision', dataEnv)).toContain('vision');
    const homeEnv = { LIRI_HOME: '/home/user/.pyapp' };
    expect(resolveOutputTracesDir(homeEnv)).toContain('traces');
    expect(resolveOutputImagesDir(homeEnv)).toContain('images');
    expect(resolveTraceViewerOutputPath(homeEnv)).toContain(
      'trace-viewer.html'
    );
  });

  it('should resolve global memory dir', () => {
    const result = resolveGlobalMemoryDir({ LIRI_DATA_DIR: '/data/path' });
    expect(result).toContain('memory');
    expect(result).toContain('global');
  });

  it('should resolve feature flags path', () => {
    const result = resolveFeatureFlagsPath({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('flags.json');
  });

  it('should resolve diagnostics dir', () => {
    const result = resolveDiagnosticsDir({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('diagnostics');
  });

  it('should resolve quick notes dir', () => {
    const result = resolveQuickNotesDir({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('knowledge');
    expect(result).toContain('quick-notes');
  });

  it('should resolve output notebooks dir', () => {
    const result = resolveOutputNotebooksDir({
      LIRI_HOME: '/home/user/.pyapp',
    });
    expect(result).toContain('output');
    expect(result).toContain('notebooks');
  });

  it('should resolve user config path', () => {
    const result = resolveUserConfigPath({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('config.json');
  });

  it('should resolve user settings path', () => {
    const result = resolveUserSettingsPath({
      LIRI_HOME: '/home/user/.pyapp',
    });
    expect(result).toContain('pyapp');
    expect(result).toContain('settings.json');
  });

  it('should resolve soul path', () => {
    const result = resolveSoulPath({ LIRI_HOME: '/home/user/.pyapp' });
    expect(result).toContain('pyapp');
    expect(result).toContain('SOUL.md');
  });
});

describe('convenience path constructors', () => {
  const testEnv = { LIRI_PROJECT_DIR: '/p' };

  it('resolveDataSubDir should join subdirectory', () => {
    const result = resolveDataSubDir('custom', testEnv);
    expect(result).toContain('custom');
  });
});

describe('ensureDir', () => {
  it('should create non-existent directory', () => {
    const tmpDir = join(tmpdir(), `test-ensure-dir-${Date.now()}`);
    try {
      ensureDir(tmpDir);
      expect(existsSync(tmpDir)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should not throw on existing directory', () => {
    const tmpDir = join(tmpdir(), `test-existing-dir-${Date.now()}`);
    try {
      mkdirSync(tmpDir, { recursive: true });
      expect(() => ensureDir(tmpDir)).not.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('ensureDataDirectories', () => {
  it('should create all data directories without error', async () => {
    const tmpDir = join(tmpdir(), `test-data-dirs-${Date.now()}`);
    try {
      ensureDataDirectories({
        LIRI_PROJECT_DIR: tmpDir,
        LIRI_HOME: join(tmpDir, 'home'),
        LIRI_DATA_DIR: join(tmpDir, 'app', 'data'),
      });
      expect(existsSync(tmpDir)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('constants', () => {
  it('should export LIRI_HOME as a string', () => {
    expect(typeof LIRI_HOME).toBe('string');
    expect(LIRI_HOME.length).toBeGreaterThan(0);
  });

  it('should export PROJECT_ROOT as a string', () => {
    expect(typeof PROJECT_ROOT).toBe('string');
    expect(PROJECT_ROOT.length).toBeGreaterThan(0);
  });
});

/**
 * P1（2026-11-03）：默认项目工作区根从 `ProjectStore` 硬编码收敛到路径注册表。
 * 语义边界：项目工作区（用户可见的代码/产物目录）**不等于**数据目录（运行数据）。
 */
describe('resolveDefaultProjectWorkspaceRoot', () => {
  const ENV_KEY = 'LIRI_PROJECTS_DIR';

  afterEach(() => {
    delete process.env[ENV_KEY];
    setUserDataDirOverride(null);
  });

  it('未设 LIRI_PROJECTS_DIR ⇒ ~/Documents/LiriProjects', () => {
    expect(resolveDefaultProjectWorkspaceRoot({})).toBe(
      join(homedir(), 'Documents', 'LiriProjects')
    );
  });

  it('LIRI_PROJECTS_DIR 覆盖（相对值亦归一化为绝对路径）', () => {
    expect(
      resolveDefaultProjectWorkspaceRoot({ [ENV_KEY]: '/x/projects' })
    ).toBe(resolve('/x/projects'));
    const relative = resolveDefaultProjectWorkspaceRoot({ [ENV_KEY]: 'rel' });
    expect(relative).toBe(resolve('rel'));
  });

  it('空白值不算覆盖（回落默认）', () => {
    expect(resolveDefaultProjectWorkspaceRoot({ [ENV_KEY]: '   ' })).toBe(
      join(homedir(), 'Documents', 'LiriProjects')
    );
  });

  it('用户设置（configuredDir）生效；环境变量优先于它', () => {
    expect(
      resolveDefaultProjectWorkspaceRoot({}, { configuredDir: '/set/projects' })
    ).toBe(resolve('/set/projects'));
    // 环境变量最高（与数据目录同口径）
    expect(
      resolveDefaultProjectWorkspaceRoot(
        { [ENV_KEY]: '/env/projects' },
        { configuredDir: '/set/projects' }
      )
    ).toBe(resolve('/env/projects'));
    // 空白设置不算配置
    expect(
      resolveDefaultProjectWorkspaceRoot({}, { configuredDir: '  ' })
    ).toBe(join(homedir(), 'Documents', 'LiriProjects'));
  });

  it('getProjectWorkspaceEnvOverride 只反映环境变量', () => {
    expect(getProjectWorkspaceEnvOverride({})).toBeNull();
    expect(getProjectWorkspaceEnvOverride({ [ENV_KEY]: '   ' })).toBeNull();
    expect(getProjectWorkspaceEnvOverride({ [ENV_KEY]: '/env/projects' })).toBe(
      resolve('/env/projects')
    );
  });

  it('与数据目录解耦：改 setUserDataDirOverride / LIRI_DATA_DIR 不影响项目工作区根', () => {
    const before = resolveDefaultProjectWorkspaceRoot({});
    setUserDataDirOverride('/some/other/data-dir');
    expect(resolveDefaultProjectWorkspaceRoot({})).toBe(before);
    expect(
      resolveDefaultProjectWorkspaceRoot({ LIRI_DATA_DIR: '/x/data' })
    ).toBe(before);
  });
});
