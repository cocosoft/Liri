/**
 * CFG-5：env 命名登记守卫。
 *
 * 注册表 envVar 必须全部为标准大写 snake（`^[A-Z][A-Z0-9_]*$`），不得出现
 * `Liri_*` / `PYAPP_*` / `PY_APP_*` 旧前缀；共用同一语义的旧前缀别名已去重。
 */
import { describe, expect, test } from 'bun:test';
import {
  RUNTIME_CONFIG_DEFINITIONS,
  getRuntimeConfigDefinition,
} from '@openliri/infra/config';

describe('CFG-5 env 命名登记守卫', () => {
  test('注册表 envVar 全部为标准大写 snake，且无 Liri_/PYAPP_/PY_APP_ 旧前缀', () => {
    for (const def of RUNTIME_CONFIG_DEFINITIONS) {
      expect(def.envVar).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(
        /^(Liri_|PYAPP_|PY_APP_)/.test(def.envVar)
      ).toBe(false);
    }
  });

  test('envVar 唯一（无重复映射）', () => {
    const envVars = RUNTIME_CONFIG_DEFINITIONS.map((def) => def.envVar);
    expect(new Set(envVars).size).toBe(envVars.length);
  });

  test('旧前缀重复别名已去重：plugins.dir / analytics.telemetryDisabled 删除', () => {
    const keys = new Set(RUNTIME_CONFIG_DEFINITIONS.map((def) => def.key));
    expect(keys.has('plugins.dir')).toBe(false);
    expect(keys.has('analytics.telemetryDisabled')).toBe(false);
  });

  test('标准 env 映射：LIRI_* 前缀与关键改名结果', () => {
    expect(getRuntimeConfigDefinition('plugins.overrideDir')?.envVar).toBe(
      'LIRI_PLUGINS_DIR'
    );
    expect(getRuntimeConfigDefinition('telemetry.disabled')?.envVar).toBe(
      'LIRI_TELEMETRY_DISABLED'
    );
    expect(getRuntimeConfigDefinition('auth.apiKey')?.envVar).toBe(
      'LIRI_API_KEY'
    );
    expect(getRuntimeConfigDefinition('runtime.model')?.envVar).toBe(
      'LIRI_MODEL'
    );
    expect(getRuntimeConfigDefinition('runtime.version')?.envVar).toBe(
      'LIRI_VERSION'
    );
    expect(getRuntimeConfigDefinition('runtime.accessibility')?.envVar).toBe(
      'LIRI_ACCESSIBILITY'
    );
    expect(
      getRuntimeConfigDefinition('promptSuggestion.enabledLegacy')?.envVar
    ).toBe('LIRI_ENABLE_PROMPT_SUGGESTION');
    expect(getRuntimeConfigDefinition('runtime.commitLogPath')?.envVar).toBe(
      'LIRI_COMMIT_LOG'
    );
    expect(
      getRuntimeConfigDefinition('performance.memoryThresholdMb')?.envVar
    ).toBe('LIRI_MEMORY_THRESHOLD_MB');
    expect(
      getRuntimeConfigDefinition('performance.memoryCheckIntervalMs')?.envVar
    ).toBe('LIRI_MEMORY_CHECK_INTERVAL_MS');
    expect(
      getRuntimeConfigDefinition('performance.cacheSizeLimitMb')?.envVar
    ).toBe('LIRI_CACHE_SIZE_LIMIT_MB');
    expect(
      getRuntimeConfigDefinition('performance.cacheExpirationMs')?.envVar
    ).toBe('LIRI_CACHE_EXPIRATION_MS');
    expect(
      getRuntimeConfigDefinition('performance.preloadThresholdMs')?.envVar
    ).toBe('LIRI_PRELOAD_THRESHOLD_MS');
  });
});
