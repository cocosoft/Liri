// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * DB Provider → ProviderRegistry 同步桥接层
 *
 * 将 ai_providers 表中用户管理的供应商动态注入到 ProviderRegistry，
 * 使 /provider add 添加的供应商可直接通过 aiService 调用。
 *
 * 优先级：DB 供应商 > 环境变量/硬编码 Provider
 */

import { providerRegistry } from './ProviderRegistry';
import { createProviderByType } from './ProviderFactory';
import type { AIProvider, ProviderConfig } from './AIProvider';
import type { ProviderRecord } from './ProviderManager';
import { ModelRegistry } from '../models/ModelRegistry';
import {
  getCredentialStore,
  CRED_STORED_MARKER,
} from '../credentials/CredentialStore';
import { getLogger } from '@openliri/infra/monitoring';
import { PROVIDER_SYNC_MISSING_CREDENTIAL_WARN_INTERVAL_MS } from '@openliri/infra/constants';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('ai:provider-sync');

/** 同一供应商的“凭据缺失”告警去重窗口（启动期多处并发同步不刷屏） */
const missingCredentialLoggedAt = new Map<string, number>();

/**
 * 「占位符但凭据缺失」判据：DB 里存的是 `__stored__`（说明**曾经**把真实密钥放进凭据文件），
 * 但凭据文件里已经没有该条目（换机只带走 DB / 凭据文件被清 / provider 重建后未重填）。
 *
 * 抽成纯函数是为了让调用侧（`aiService` 的兜底路径）与同步侧共用**同一判据**，
 * 避免两处各写一份 `=== '__stored__'` 而漂移。
 */
export function needsCredentialRepair(
  record: Pick<ProviderRecord, 'apiKey'>,
  hasCredential: boolean
): boolean {
  return record.apiKey === CRED_STORED_MARKER && !hasCredential;
}

/** 凭据缺失时给用户看的**可操作**文案（不含密钥、含修复路径） */
export function missingCredentialMessage(providerName: string): string {
  return (
    `供应商「${providerName}」的 API Key 未配置（凭据文件里缺少该条目），` +
    '请到「模型管理 → 供应商」重新填写 API Key 后重试'
  );
}

/**
 * 将 DB ProviderRecord 转换为 ProviderConfig
 * P0 凭据迁移（2026-08-28）：DB api_key 为占位标记时，
 * 真实密钥从独立 CredentialStore 读取。
 *
 * 2026-10-22 修复（实测 401「auth header format should be Bearer sk-...」）：
 * 占位符解析不到真实密钥时**不再静默回落空串** —— 那会让 `OpenAIProvider` 拼出
 * `Authorization: Bearer `（空值）发到上游，用户只看到供应商的英文 401。
 * 现改为 fail-fast 抛可读错误（含供应商名与修复路径）。
 */
export function recordToConfig(record: ProviderRecord): ProviderConfig {
  const credentialStore = getCredentialStore();
  if (needsCredentialRepair(record, credentialStore.has(record.id))) {
    throw new AppError(
      missingCredentialMessage(record.name),
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.MEDIUM,
      'AI_CRED_1001'
    );
  }

  const config: ProviderConfig = {
    apiKey:
      record.apiKey === CRED_STORED_MARKER
        ? getCredentialStore().get(record.id) || ''
        : record.apiKey || '',
    baseUrl: record.baseUrl,
  };

  // 注入自定义 headers（如果配置了）
  const headers = record.headers;
  if (headers && Object.keys(headers).length > 0) {
    config['headers'] = headers;
  }

  return config;
}

/** 每个 DB 供应商最近一次成功同步的配置指纹（2026-12-25：读接口轮询时避免重复替换/刷屏） */
const syncedProviderFingerprints = new Map<string, string>();

/** DB provider ID → Registry ID 的双向映射，用于 provide/setModel 回写 */
const dbToRegistry: Map<string, string> = new Map();

function providerConfigFingerprint(
  record: ProviderRecord,
  config: ProviderConfig
): string {
  const headerMap = config.headers as Record<string, unknown> | undefined;
  const headers = headerMap
    ? Object.keys(headerMap)
        .sort()
        .map((k) => `${k}=${String(headerMap[k])}`)
        .join('&')
    : '';
  return JSON.stringify([
    record.id,
    record.name,
    record.providerType,
    config.baseUrl,
    config.apiKey,
    headers,
  ]);
}

/**
 * 同步单个 DB 供应商到 ProviderRegistry
 *
 * @returns `{ ok, changed }`：凭据缺失 ⇒ `ok=false`（**不注册空凭据实例**）；
 *          配置指纹未变且注册表已有同 id 实例 ⇒ `ok=true, changed=false`（跳过重建/替换）
 */
function syncOneProvider(record: ProviderRecord): {
  ok: boolean;
  changed: boolean;
} {
  // 用 DB 的 UUID 作为 registry 中的 ID
  const registryId = `db:${record.id}`;
  let config: ProviderConfig;
  try {
    config = recordToConfig(record);
  } catch (err) {
    // 凭据缺失属**配置问题**、不是同步故障：warn 级如实记录并跳过该供应商。
    // 调用侧（`aiService`）另有兜底（`findMissingCredentialProvider`）把可读错误抛给用户。
    const now = Date.now();
    const lastLoggedAt = missingCredentialLoggedAt.get(record.id) ?? 0;
    if (
      now - lastLoggedAt >=
      PROVIDER_SYNC_MISSING_CREDENTIAL_WARN_INTERVAL_MS
    ) {
      missingCredentialLoggedAt.set(record.id, now);
      logger.warning(
        '供应商凭据缺失，已跳过注册（请到 模型管理 → 供应商 重新填写 API Key）',
        { provider: record.name, providerId: record.id, error: String(err) }
      );
    }
    // 若此前已同步过该 Provider，旧实例（含旧密钥）必须移出 Registry，
    // 否则凭据失效后请求仍可能命中缓存旧实例直到进程重启。
    providerRegistry.unregister(registryId);
    syncedProviderFingerprints.delete(record.id);
    dbToRegistry.delete(record.id);
    return { ok: false, changed: false };
  }
  // KB-PROV-FIX（2026-08-28）：在 createProviderByType 之前把 DB 凭据写入
  // ModelRegistry.providerConfigs——OpenAIProvider 构造时 resolveApiKey()/
  // resolveBaseUrl() 从 providerConfigs 读（YAML 无 DB provider 配置），
  // 否则 this.apiKey 为空、baseUrl 回退 OpenAI 官方默认 → 连接失败
  ModelRegistry.getInstance().setProviderConfig(record.providerType, {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
  });
  const fingerprint = providerConfigFingerprint(record, config);
  if (
    syncedProviderFingerprints.get(record.id) === fingerprint &&
    providerRegistry.has(registryId)
  ) {
    return { ok: true, changed: false };
  }
  const provider = createProviderByType(record.providerType, config);

  if (!provider) {
    logger.warning(`无法创建供应商: type=${record.providerType}`);
    return { ok: false, changed: false };
  }

  // 覆盖 provider 的 id 和 displayName 为 DB 中的值
  // 使用 Object.create 保留原型链（确保 chat、chatStream 等原型方法可用）
  const wrapped = Object.create(provider) as AIProvider;
  Object.defineProperties(wrapped, {
    id: {
      get() {
        return registryId;
      },
      configurable: true,
      enumerable: true,
    },
    displayName: {
      get() {
        return record.name;
      },
      configurable: true,
      enumerable: true,
    },
    // KB-EMBED-FIX（2026-08-28）：把 DB 凭据直接挂到实例上——
    // BaseAIProvider.setApiKey 是空实现（子类按需覆盖），且 EmbeddingManager
    // _resolveEmbeddingProvider 直接读 provider.apiKey/baseUrl 字段；此前拿不到
    // DB 值，嵌入任务静默降级 local(Ollama) 后失败（已配置却"不可用"的根因）
    apiKey: {
      value: config.apiKey,
      configurable: true,
      enumerable: true,
    },
    baseUrl: {
      value: config.baseUrl,
      configurable: true,
      enumerable: true,
    },
  });

  // 原子替换：同 id 覆盖，无 unregister→register 间隙，保留默认 provider 状态
  providerRegistry.replace(wrapped);

  // 注册类型别名，使 getByModel() 能通过 providerType 精确查找 DB 同步的 Provider
  providerRegistry.setProviderTypeAlias(record.providerType, registryId);

  syncedProviderFingerprints.set(record.id, fingerprint);
  missingCredentialLoggedAt.delete(record.id);
  logger.debug(`DB供应商已同步: ${record.name} (${registryId})`);
  return { ok: true, changed: true };
}

/**
 * 全量同步：从 DB 读取所有活跃供应商 → ProviderRegistry
 *
 * 保留环境变量注册的预置 Provider（id: anthropic/openai/deepseek 等），
 * 但优先使用 DB 中 active 的供应商。
 *
 * 同步内容：
 *   1. 供应商注册（providers 表 → ProviderRegistry）
 *   2. 模型→Provider 映射（model_registry 表 → getByModel 精确查找）
 *
 * @returns 同步的供应商数量
 */
export async function syncDBProvidersToRegistry(): Promise<number> {
  try {
    const { getProviderManager } = await import('./ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();

    const providers = await providerManager.listProviders({ isActive: true });

    let count = 0;
    let changedCount = 0;

    for (const record of providers) {
      try {
        const result = syncOneProvider(record);
        if (!result.ok) continue;
        dbToRegistry.set(record.id, `db:${record.id}`);
        count++;
        if (result.changed) changedCount++;
      } catch (err) {
        void handleError(err, {
          module: 'ai:provider-sync',
          action: 'syncOneProvider',
          context: { name: record.name },
        });
      }
    }

    // 同步模型→Provider 映射（model_registry.model_id → providerType）
    await syncModelToProviderMappings(providers);

    if (changedCount > 0) {
      logger.info(`已同步 ${count} 个 DB 供应商到 ProviderRegistry`);
    } else if (count > 0) {
      logger.debug(`DB 供应商无变化（${count} 个），跳过重复注册`);
    }

    return count;
  } catch (err) {
    void handleError(err, {
      module: 'ai:provider-sync',
      action: 'syncDBProvidersToRegistry',
    });
    return 0;
  }
}

/**
 * 从 model_registry 表构建模型名→Provider 类型映射
 * 注入到 ProviderRegistry 供 getByModel() 精确查找
 */
async function syncModelToProviderMappings(
  providerRecords: ProviderRecord[]
): Promise<void> {
  try {
    const { modelPricingService } = await import('@modules/ai');
    await modelPricingService.initialize();
    const allModels = await modelPricingService.getAllPricing();

    // 构建 providerId → providerType 的快速查找
    // 同时兼容 model_registry.provider_id 存 provider_type 类型名（如 'deepseek'）的场景
    const providerTypeById = new Map<string, string>();
    /** DB Provider UUID → 精确注册 id（db:<uuid>），同类型多实例时避免路由到错误 Provider */
    const registryIdById = new Map<string, string>();
    /** 同上口径，但取供应商**显示名**（供"供应商未就绪"类报错给出可读名，非硬编码） */
    const providerNameById = new Map<string, string>();
    for (const p of providerRecords) {
      providerTypeById.set(p.id, p.providerType);
      providerTypeById.set(p.providerType, p.providerType);
      registryIdById.set(p.id, `db:${p.id}`);
      providerNameById.set(p.id, p.name);
      providerNameById.set(p.providerType, p.name);
    }

    const mappings = new Map<string, string>();
    const registryMappings = new Map<string, string>();
    const labels = new Map<string, string>();
    for (const m of allModels) {
      if (!m.modelId || !m.providerId) continue;
      const providerType = providerTypeById.get(m.providerId);
      if (providerType) {
        mappings.set(m.modelId.toLowerCase(), providerType);
        const registryId = registryIdById.get(m.providerId);
        if (registryId) {
          registryMappings.set(m.modelId.toLowerCase(), registryId);
        }
        const name = providerNameById.get(m.providerId);
        if (name) labels.set(m.modelId.toLowerCase(), name);
      }
    }

    providerRegistry.setModelMappings(mappings);
    providerRegistry.setModelRegistryMappings(registryMappings);
    providerRegistry.setModelProviderLabels(labels);
    logger.debug(`模型→Provider 映射已同步: ${mappings.size} 条`);
  } catch (err) {
    void handleError(err, {
      module: 'ai:provider-sync',
      action: 'syncModelToProviderMappings',
    });
  }
}

/**
 * 找出该 providerType 下「占位符但凭据缺失」的 DB 供应商（供调用侧 fail-fast）
 *
 * 为什么需要：凭据缺失的供应商会被同步环节**跳过注册**（不造空凭据实例），但
 * `model_registry` 里"模型 → providerType"的映射仍在 ⇒ `aiService` 会走
 * `providerRegistry.getOrCreate(providerType, { apiKey: env ?? '' })` 临时造一个**空键**实例
 * 并把请求发出去（旧行为 = 上游 401）。这里给出"该类型确实缺凭据"的事实，让调用侧改成可读报错。
 *
 * @returns 命中的供应商（无则 `null`；查库失败同样返回 `null`，保持调用侧原行为）
 */
export async function findMissingCredentialProvider(
  providerType: string
): Promise<{ id: string; name: string; providerType: string } | null> {
  try {
    const { getProviderManager } = await import('./ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const providers = await providerManager.listProviders({ isActive: true });
    const credentialStore = getCredentialStore();
    for (const record of providers) {
      if (record.providerType !== providerType) continue;
      if (needsCredentialRepair(record, credentialStore.has(record.id))) {
        return {
          id: record.id,
          name: record.name,
          providerType: record.providerType,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 注册单个供应商到 Registry（供 /provider add 实时生效）
 */
export async function registerProviderFromDB(
  providerId: string
): Promise<boolean> {
  try {
    const { getProviderManager } = await import('./ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();

    const record = await providerManager.getProvider(providerId);
    if (!record) return false;

    // 停用供应商不得注册/残留在运行时 Registry（编辑/创建/切换补注册路径共用本守卫）
    if (!record.isActive) {
      unregisterProviderFromRegistry(providerId);
      return false;
    }

    if (!syncOneProvider(record)) return false;
    dbToRegistry.set(record.id, `db:${record.id}`);
    return true;
  } catch (err) {
    void handleError(err, {
      module: 'ai:provider-sync',
      action: 'registerProviderFromDB',
      context: { providerId },
    });
    return false;
  }
}

/**
 * 从 Registry 中移除 DB 供应商（供 /provider delete 实时生效）
 */
export function unregisterProviderFromRegistry(providerId: string): boolean {
  const registryId = `db:${providerId}`;
  // unregister() 自动清理 providerTypeToId 中的对应条目
  dbToRegistry.delete(providerId);
  syncedProviderFingerprints.delete(providerId);
  return providerRegistry.unregister(registryId);
}

/**
 * 获取 DB providerId 对应的 Registry ID
 */
export function getRegistryId(dbProviderId: string): string | undefined {
  return dbToRegistry.get(dbProviderId);
}

export const ProviderSyncService = {
  syncDBProvidersToRegistry,
  registerProviderFromDB,
  unregisterProviderFromRegistry,
  getRegistryId,
};
