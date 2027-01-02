/**
 * 2026-12-25（运行期日志/资源取证）：`syncDBProvidersToRegistry()` 被模型列表/能力等读接口
 * 反复调用时，每次都重建并 replace 全部 DB Provider + info 日志刷屏。
 * 未变化的 Provider 必须跳过重复注册；配置变更时仍需重新同步。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { getLogger } from '@openliri/infra/monitoring';
import { getProviderManager } from '../../src/ai/providers/ProviderManager';
import { providerRegistry } from '../../src/ai/providers/ProviderRegistry';
import {
  registerProviderFromDB,
  syncDBProvidersToRegistry,
} from '../../src/ai/providers/ProviderSyncService';
import { CRED_STORED_MARKER } from '../../src/ai/credentials/CredentialStore';
import type { ProviderRecord } from '../../src/ai/providers/ProviderManager';
import type { AIProvider } from '../../src/ai/providers/AIProvider';

describe('syncDBProvidersToRegistry 幂等（避免轮询刷屏/重复替换）', () => {
  it('配置未变化 ⇒ 不重复 replace / 不重复 info 日志；配置变化后重新同步', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const id = `test-provider-sync-${suffix}`;
    const record = {
      id,
      name: `TestProvider-${suffix}`,
      providerType: 'openai',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'sk-test-idempotent',
      isActive: true,
    } as unknown as ProviderRecord;

    const pm = getProviderManager();
    const initSpy = spyOn(pm, 'initialize').mockResolvedValue(undefined);
    const listSpy = spyOn(pm, 'listProviders').mockResolvedValue([record]);
    const originalReplace = providerRegistry.replace.bind(providerRegistry);
    const replaceSpy = spyOn(providerRegistry, 'replace').mockImplementation(
      (provider: AIProvider) => originalReplace(provider)
    );
    const syncLogger = getLogger('ai:provider-sync');
    const infoSpy = spyOn(syncLogger, 'info').mockImplementation(() => {});
    try {
      expect(await syncDBProvidersToRegistry()).toBe(1);
      expect(await syncDBProvidersToRegistry()).toBe(1);

      // 首次注册 1 次；第二次完全相同 → 跳过 replace 与 info 日志
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledTimes(1);

      // DB 配置变化 ⇒ 指纹变化，重新 replace 并记录一次 info
      const changed = {
        ...record,
        baseUrl: 'http://127.0.0.1:2',
      } as unknown as ProviderRecord;
      listSpy.mockResolvedValue([changed]);
      expect(await syncDBProvidersToRegistry()).toBe(1);
      expect(replaceSpy).toHaveBeenCalledTimes(2);
      expect(infoSpy).toHaveBeenCalledTimes(2);
    } finally {
      infoSpy.mockRestore();
      replaceSpy.mockRestore();
      listSpy.mockRestore();
      initSpy.mockRestore();
      providerRegistry.unregister(`db:${id}`);
    }
  });

  it('凭据缺失时注销已同步的旧运行时 Provider 并返回 0', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const id = `test-provider-missing-cred-${suffix}`;
    const record = {
      id,
      name: `TestMissingCred-${suffix}`,
      providerType: 'openai',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'sk-test-sync',
      isActive: true,
    } as unknown as ProviderRecord;

    const pm = getProviderManager();
    const initSpy = spyOn(pm, 'initialize').mockResolvedValue(undefined);
    const listSpy = spyOn(pm, 'listProviders').mockResolvedValue([record]);
    const syncLogger = getLogger('ai:provider-sync');
    const infoSpy = spyOn(syncLogger, 'info').mockImplementation(() => {});
    try {
      expect(await syncDBProvidersToRegistry()).toBe(1);
      expect(providerRegistry.has(`db:${id}`)).toBe(true);

      const missingCred = {
        ...record,
        apiKey: CRED_STORED_MARKER,
      } as unknown as ProviderRecord;
      listSpy.mockResolvedValue([missingCred]);
      expect(await syncDBProvidersToRegistry()).toBe(0);
      expect(providerRegistry.has(`db:${id}`)).toBe(false);
    } finally {
      infoSpy.mockRestore();
      listSpy.mockRestore();
      initSpy.mockRestore();
      providerRegistry.unregister(`db:${id}`);
    }
  });

  it('registerProviderFromDB 对停用记录不注册并清理残留实例', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const id = `test-provider-inactive-${suffix}`;
    const record = {
      id,
      name: `TestInactive-${suffix}`,
      providerType: 'openai',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'sk-test',
      isActive: false,
    } as unknown as ProviderRecord;

    providerRegistry.register({
      id: `db:${id}`,
      displayName: 'StaleInstance',
    } as unknown as AIProvider);

    const pm = getProviderManager();
    const initSpy = spyOn(pm, 'initialize').mockResolvedValue(undefined);
    const getSpy = spyOn(pm, 'getProvider').mockResolvedValue(record);
    try {
      expect(await registerProviderFromDB(id)).toBe(false);
      expect(providerRegistry.has(`db:${id}`)).toBe(false);
    } finally {
      getSpy.mockRestore();
      initSpy.mockRestore();
      providerRegistry.unregister(`db:${id}`);
    }
  });

  it('凭据缺失在去重窗口内重复同步只告警一次', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const id = `test-provider-missing-dedupe-${suffix}`;
    const record = {
      id,
      name: `TestMissingDedupe-${suffix}`,
      providerType: 'openai',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: CRED_STORED_MARKER,
      isActive: true,
    } as unknown as ProviderRecord;

    const pm = getProviderManager();
    const initSpy = spyOn(pm, 'initialize').mockResolvedValue(undefined);
    const listSpy = spyOn(pm, 'listProviders').mockResolvedValue([record]);
    const syncLogger = getLogger('ai:provider-sync');
    const warnSpy = spyOn(syncLogger, 'warning').mockImplementation(() => {});
    try {
      expect(await syncDBProvidersToRegistry()).toBe(0);
      expect(await syncDBProvidersToRegistry()).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      listSpy.mockRestore();
      initSpy.mockRestore();
      providerRegistry.unregister(`db:${id}`);
    }
  });
});
