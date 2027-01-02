/**
 * CFG-1：类型化运行时配置注册表 + 唯一 accessor（2027-01-02）。
 *
 * 覆盖：key 登记元数据完整、默认值、优先级（override > env > default）、类型/边界校验、
 * 枚举映射、secret 不进快照、未登记 key fail-closed。
 */
import { describe, expect, test } from 'bun:test';
import {
  RUNTIME_CONFIG_DEFINITIONS,
  getRuntimeConfig,
  getRuntimeConfigDefinition,
  getRuntimeConfigRegistrySnapshot,
  listRuntimeConfigDefinitions,
} from '@openliri/infra/config';

describe('RuntimeConfig 注册表（CFG-1）', () => {
  test('登记表元数据完整、key/env 唯一', () => {
    expect(RUNTIME_CONFIG_DEFINITIONS.length).toBeGreaterThanOrEqual(5);
    const keys = new Set<string>();
    const envVars = new Set<string>();
    for (const def of RUNTIME_CONFIG_DEFINITIONS) {
      expect(def.key.trim().length).toBeGreaterThan(0);
      expect(def.owner.trim().length).toBeGreaterThan(0);
      expect(def.description.trim().length).toBeGreaterThan(0);
      expect(['string', 'number', 'boolean', 'enum']).toContain(def.type);
      expect(def.envVar.trim().length).toBeGreaterThan(0);
      expect(def.defaultValue).toBeDefined();
      expect(Array.isArray(def.precedence)).toBe(true);
      expect(typeof def.hotReload).toBe('boolean');
      expect(typeof def.secret).toBe('boolean');
      expect(keys.has(def.key), `重复 key: ${def.key}`).toBe(false);
      keys.add(def.key);
      // 同一 envVar 可被多个 key 复用（按语义拆分），但这里当前不重复
      envVars.add(def.envVar);
      expect(getRuntimeConfigDefinition(def.key)).toBe(def);
    }
    expect(envVars.size).toBe(RUNTIME_CONFIG_DEFINITIONS.length);
    expect(listRuntimeConfigDefinitions()).toEqual(RUNTIME_CONFIG_DEFINITIONS);
  });

  test('未登记 key ⇒ fail-closed', () => {
    expect(() => getRuntimeConfig('not.registered.key')).toThrow(
      /未登记|CONFIG_KEY_UNREGISTERED/
    );
  });

  test('优先级：显式 override > env > default', () => {
    const key = 'ai.embedding.circuit.failureThreshold';
    expect(getRuntimeConfig<number>(key, { env: {} })).toBe(2);
    expect(
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_FAILURE_THRESHOLD: '5' },
      })
    ).toBe(5);
    expect(
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_FAILURE_THRESHOLD: '5' },
        overrides: { [key]: '7' },
      })
    ).toBe(7);
  });

  test('number 类型校验：整数/正数边界与非法值', () => {
    const key = 'ai.embedding.circuit.cooldownMs';
    expect(getRuntimeConfig<number>(key, { env: {} })).toBe(300_000);
    expect(
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_COOLDOWN_MS: '1234' },
      })
    ).toBe(1234);
    expect(() =>
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_COOLDOWN_MS: 'abc' },
      })
    ).toThrow();
    expect(() =>
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_COOLDOWN_MS: '0' },
      })
    ).toThrow();
    expect(() =>
      getRuntimeConfig<number>(key, {
        env: { EMBEDDING_CIRCUIT_COOLDOWN_MS: '1.5' },
      })
    ).toThrow();
  });

  test('boolean 类型解析（true/1/yes/on vs false/0/no/off）与非法值', () => {
    const key = 'runtime.dshCompat.autoProvision';
    expect(getRuntimeConfig<boolean>(key, { env: {} })).toBe(false);
    for (const raw of ['true', '1', 'yes', 'on', ' TRUE ']) {
      expect(
        getRuntimeConfig<boolean>(key, {
          env: { LIRI_DSH_COMPAT_AUTO_PROVISION: raw },
        })
      ).toBe(true);
    }
    for (const raw of ['false', '0', 'no', 'off']) {
      expect(
        getRuntimeConfig<boolean>(key, {
          env: { LIRI_DSH_COMPAT_AUTO_PROVISION: raw },
        })
      ).toBe(false);
    }
    expect(() =>
      getRuntimeConfig<boolean>(key, {
        env: { LIRI_DSH_COMPAT_AUTO_PROVISION: 'maybe' },
      })
    ).toThrow();
  });

  test('enum 类型映射（LIRI_DSH_COMPAT_ENABLED：未设/true/false）与非法值', () => {
    const key = 'runtime.dshCompat.enabled';
    expect(getRuntimeConfig<string>(key, { env: {} })).toBe('auto');
    expect(
      getRuntimeConfig<string>(key, {
        env: { LIRI_DSH_COMPAT_ENABLED: 'true' },
      })
    ).toBe('eager');
    expect(
      getRuntimeConfig<string>(key, {
        env: { LIRI_DSH_COMPAT_ENABLED: 'false' },
      })
    ).toBe('disabled');
    expect(() =>
      getRuntimeConfig<string>(key, {
        env: { LIRI_DSH_COMPAT_ENABLED: 'sometimes' },
      })
    ).toThrow();
  });

  test('string 类型与默认值（profile）', () => {
    const key = 'runtime.dshCompat.profile';
    expect(getRuntimeConfig<string>(key, { env: {} })).toBe('liri');
    expect(
      getRuntimeConfig<string>(key, { env: { LIRI_DSH_PROFILE: ' custom ' } })
    ).toBe('custom');
  });

  test('secret key 不进入普通快照（脱敏）', () => {
    const snapshot = getRuntimeConfigRegistrySnapshot({
      env: { ANTHROPIC_API_KEY: 'sk-ant-secret-value' },
    });
    expect(snapshot.values['ai.anthropic.apiKey']).not.toBe(
      'sk-ant-secret-value'
    );
    expect(JSON.stringify(snapshot)).not.toContain('sk-ant-secret-value');
    expect(
      snapshot.definitions.find((d) => d.key === 'ai.anthropic.apiKey')?.secret
    ).toBe(true);
  });

  test('图像 Provider 凭据登记为 secret key：可经 env 读取、默认空、快照脱敏', () => {
    expect(getRuntimeConfig<string>('ai.replicate.apiToken', { env: {} })).toBe(
      ''
    );
    expect(getRuntimeConfig<string>('ai.stability.apiKey', { env: {} })).toBe(
      ''
    );
    expect(
      getRuntimeConfig<string>('ai.replicate.apiToken', {
        env: { REPLICATE_API_TOKEN: 'r8-secret-token' },
      })
    ).toBe('r8-secret-token');
    expect(
      getRuntimeConfig<string>('ai.stability.apiKey', {
        env: { STABILITY_API_KEY: 'sk-stability-secret' },
      })
    ).toBe('sk-stability-secret');
    const snapshot = getRuntimeConfigRegistrySnapshot({
      env: {
        REPLICATE_API_TOKEN: 'r8-secret-token',
        STABILITY_API_KEY: 'sk-stability-secret',
      },
    });
    expect(snapshot.values['ai.replicate.apiToken']).toBe('***');
    expect(snapshot.values['ai.stability.apiKey']).toBe('***');
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('r8-secret-token');
    expect(serialized).not.toContain('sk-stability-secret');
  });
});
