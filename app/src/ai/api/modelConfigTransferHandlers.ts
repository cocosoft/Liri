/**
 * #527：模型管理域配置导出/导入（不含凭据），支持 dry-run 预览与逐项失败明细。
 * GET /v1/models/config/export
 * POST /v1/models/config/import
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { modelPricingService } from '../models/ModelPricingService.js';
import { parseBody, sendError } from './utils.js';

export const MODEL_CONFIG_SCHEMA_VERSION = 1;

interface ExportedProvider {
  name: string;
  providerType: string;
  baseUrl?: string;
  modelsUrl?: string;
  requiresAuth?: boolean;
  category?: string;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
}

interface ExportedModel {
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: string[];
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  billingMode?: string;
  pricePerRequest?: number;
  pricingSource?: string;
  enabled?: boolean;
  isCustom?: boolean;
  providerRef?: { name: string; providerType: string };
}

export interface ModelConfigExport {
  schemaVersion: number;
  exportedAt: string;
  providers: ExportedProvider[];
  models: ExportedModel[];
  tasks: Record<string, string>;
  fallbacks: Record<string, string>;
  phaseMapping: Record<string, string>;
}

export async function exportModelManagementConfig(): Promise<ModelConfigExport> {
  const { modelRouter } = await import('../modelRouter.js');
  const providerManager = (
    await import('../providers/ProviderManager.js')
  ).getProviderManager();
  await providerManager.initialize();
  await modelPricingService.initialize();
  const providers = await providerManager.listProviders();
  const exportedProviders: ExportedProvider[] = providers.map((p) => ({
    name: p.name,
    providerType: p.providerType,
    ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
    ...(p.modelsUrl !== undefined ? { modelsUrl: p.modelsUrl } : {}),
    ...(p.requiresAuth !== undefined ? { requiresAuth: p.requiresAuth } : {}),
    ...(p.category !== undefined ? { category: p.category } : {}),
    ...(p.isActive !== undefined ? { isActive: p.isActive } : {}),
    ...(p.sortIndex !== undefined ? { sortIndex: p.sortIndex } : {}),
    ...(p.notes !== undefined ? { notes: p.notes } : {}),
    ...(p.icon !== undefined ? { icon: p.icon } : {}),
    ...(p.iconColor !== undefined ? { iconColor: p.iconColor } : {}),
  }));
  const providerByKey = new Map(
    providers.map((p) => [`${p.name}\u0000${p.providerType}`, p])
  );
  const allModels = await modelPricingService.getAllPricing();
  const exportedModels: ExportedModel[] = allModels.map((m) => {
    const provider =
      providers.find((p) => p.id === m.providerId) ??
      providers.find((p) => p.providerType === m.providerId);
    return {
      modelId: m.modelId,
      ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
      ...(m.contextWindow !== undefined
        ? { contextWindow: m.contextWindow }
        : {}),
      ...(m.maxOutputTokens !== undefined
        ? { maxOutputTokens: m.maxOutputTokens }
        : {}),
      ...(m.capabilities !== undefined
        ? { capabilities: [...m.capabilities] }
        : {}),
      ...(m.inputCostPerMillion !== undefined
        ? { inputCostPerMillion: m.inputCostPerMillion }
        : {}),
      ...(m.outputCostPerMillion !== undefined
        ? { outputCostPerMillion: m.outputCostPerMillion }
        : {}),
      ...(m.cacheReadCostPerMillion !== undefined
        ? { cacheReadCostPerMillion: m.cacheReadCostPerMillion }
        : {}),
      ...(m.cacheWriteCostPerMillion !== undefined
        ? { cacheWriteCostPerMillion: m.cacheWriteCostPerMillion }
        : {}),
      ...(m.billingMode !== undefined ? { billingMode: m.billingMode } : {}),
      ...(m.pricePerRequest !== undefined
        ? { pricePerRequest: m.pricePerRequest }
        : {}),
      ...(m.pricingSource !== undefined
        ? { pricingSource: m.pricingSource }
        : {}),
      ...(m.enabled !== undefined ? { enabled: m.enabled } : {}),
      ...(m.isCustom !== undefined ? { isCustom: m.isCustom } : {}),
      ...(provider
        ? {
            providerRef: {
              name: provider.name,
              providerType: provider.providerType,
            },
          }
        : {}),
    };
  });
  void providerByKey;
  return {
    schemaVersion: MODEL_CONFIG_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    providers: exportedProviders,
    models: exportedModels,
    tasks: modelRouter.getTasks() as Record<string, string>,
    fallbacks: modelRouter.getFallbacks(),
    phaseMapping: modelRouter.getPhaseMapping() as Record<string, string>,
  };
}

interface ImportResultItem {
  kind: 'provider' | 'model' | 'task' | 'phase';
  target: string;
  action: 'create' | 'update' | 'skip';
  ok: boolean;
  error?: string;
}

export async function importModelManagementConfig(
  payload: Record<string, unknown>,
  options: { dryRun?: boolean; mode?: 'merge' | 'replace' } = {}
): Promise<{
  schemaVersion: number;
  dryRun: boolean;
  mode: 'merge' | 'replace';
  preview: { create: number; update: number; skip: number };
  results: ImportResultItem[];
  succeeded: number;
  failed: number;
}> {
  if (payload.schemaVersion !== MODEL_CONFIG_SCHEMA_VERSION) {
    throw new Error(
      `不支持的 schemaVersion: ${String(payload.schemaVersion)}（期望 ${MODEL_CONFIG_SCHEMA_VERSION}）`
    );
  }
  if (!Array.isArray(payload.providers) || !Array.isArray(payload.models)) {
    throw new Error('providers 与 models 必须是数组');
  }
  const dryRun = options.dryRun === true;
  const mode = options.mode === 'replace' ? 'replace' : 'merge';
  const providerManager = (
    await import('../providers/ProviderManager.js')
  ).getProviderManager();
  await providerManager.initialize();
  await modelPricingService.initialize();
  const existingProviders = await providerManager.listProviders();
  const existingModels = await modelPricingService.getAllPricing();
  const results: ImportResultItem[] = [];
  const providerIdByKey = new Map(
    existingProviders.map((p) => [`${p.name}\u0000${p.providerType}`, p.id])
  );
  const existingModelIds = new Set(existingModels.map((m) => m.modelId));
  const incomingProviders = payload.providers as Array<Record<string, unknown>>;
  const incomingModels = payload.models as Array<Record<string, unknown>>;

  for (const raw of incomingProviders) {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const providerType =
      typeof raw.providerType === 'string' ? raw.providerType.trim() : '';
    if (!name || !providerType) {
      results.push({
        kind: 'provider',
        target: String(raw.name ?? raw.providerType ?? ''),
        action: 'skip',
        ok: false,
        error: '供应商缺少 name/providerType',
      });
      continue;
    }
    const key = `${name}\u0000${providerType}`;
    const existingId = providerIdByKey.get(key);
    const action: 'create' | 'update' = existingId ? 'update' : 'create';
    if (dryRun) {
      results.push({
        kind: 'provider',
        target: `${name}(${providerType})`,
        action,
        ok: true,
      });
      continue;
    }
    try {
      const params = {
        name,
        providerType,
        baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
        ...(typeof raw.modelsUrl === 'string'
          ? { modelsUrl: raw.modelsUrl }
          : {}),
        ...(typeof raw.requiresAuth === 'boolean'
          ? { requiresAuth: raw.requiresAuth }
          : {}),
        ...(typeof raw.category === 'string' ? { category: raw.category } : {}),
        ...(typeof raw.isActive === 'boolean'
          ? { isActive: raw.isActive }
          : {}),
        ...(typeof raw.sortIndex === 'number'
          ? { sortIndex: raw.sortIndex }
          : {}),
        ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
        ...(typeof raw.icon === 'string' ? { icon: raw.icon } : {}),
        ...(typeof raw.iconColor === 'string'
          ? { iconColor: raw.iconColor }
          : {}),
      };
      let saved;
      if (existingId) {
        saved = await providerManager.updateProvider(
          existingId,
          params as never
        );
      } else {
        saved = await providerManager.createProvider(params as never);
      }
      if (!saved) throw new Error('供应商写入失败');
      providerIdByKey.set(key, saved.id);
      results.push({
        kind: 'provider',
        target: `${name}(${providerType})`,
        action,
        ok: true,
      });
    } catch (err) {
      results.push({
        kind: 'provider',
        target: `${name}(${providerType})`,
        action,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const raw of incomingModels) {
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    if (!modelId) {
      results.push({
        kind: 'model',
        target: '',
        action: 'skip',
        ok: false,
        error: '模型缺少 modelId',
      });
      continue;
    }
    const action: 'create' | 'update' = existingModelIds.has(modelId)
      ? 'update'
      : 'create';
    if (dryRun) {
      results.push({ kind: 'model', target: modelId, action, ok: true });
      continue;
    }
    try {
      const ref = raw.providerRef as
        | { name?: unknown; providerType?: unknown }
        | undefined;
      let providerId: string | undefined;
      if (
        ref &&
        typeof ref.name === 'string' &&
        typeof ref.providerType === 'string'
      ) {
        providerId = providerIdByKey.get(
          `${ref.name}\u0000${ref.providerType}`
        );
      } else if (raw.providerId !== undefined) {
        providerId = String(raw.providerId);
      }
      const existing = existingModels.find((m) => m.modelId === modelId);
      const params = {
        modelId,
        inputCostPerMillion: existing?.inputCostPerMillion ?? 0,
        outputCostPerMillion: existing?.outputCostPerMillion ?? 0,
        providerId,
        ...(typeof raw.displayName === 'string'
          ? { displayName: raw.displayName }
          : {}),
        ...(typeof raw.contextWindow === 'number'
          ? { contextWindow: raw.contextWindow }
          : {}),
        ...(typeof raw.maxOutputTokens === 'number'
          ? { maxOutputTokens: raw.maxOutputTokens }
          : {}),
        ...(Array.isArray(raw.capabilities)
          ? { capabilities: raw.capabilities }
          : {}),
        ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
        ...(typeof raw.isCustom === 'boolean'
          ? { isCustom: raw.isCustom }
          : {}),
        ...(typeof raw.inputCostPerMillion === 'number'
          ? { inputCostPerMillion: raw.inputCostPerMillion }
          : {}),
        ...(typeof raw.outputCostPerMillion === 'number'
          ? { outputCostPerMillion: raw.outputCostPerMillion }
          : {}),
        ...(typeof raw.cacheReadCostPerMillion === 'number'
          ? { cacheReadCostPerMillion: raw.cacheReadCostPerMillion }
          : {}),
        ...(typeof raw.cacheWriteCostPerMillion === 'number'
          ? { cacheWriteCostPerMillion: raw.cacheWriteCostPerMillion }
          : {}),
        ...(typeof raw.billingMode === 'string'
          ? { billingMode: raw.billingMode }
          : {}),
        ...(typeof raw.pricePerRequest === 'number'
          ? { pricePerRequest: raw.pricePerRequest }
          : {}),
        ...(typeof raw.pricingSource === 'string'
          ? { pricingSource: raw.pricingSource }
          : {}),
      };
      await modelPricingService.upsertPricing(params as never);
      existingModelIds.add(modelId);
      results.push({ kind: 'model', target: modelId, action, ok: true });
    } catch (err) {
      results.push({
        kind: 'model',
        target: modelId,
        action,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const { modelRouter } = await import('../modelRouter.js');
  const tasks =
    payload.tasks && typeof payload.tasks === 'object'
      ? (payload.tasks as Record<string, string>)
      : undefined;
  const fallbacks =
    payload.fallbacks && typeof payload.fallbacks === 'object'
      ? (payload.fallbacks as Record<string, string>)
      : undefined;
  const phases =
    payload.phaseMapping && typeof payload.phaseMapping === 'object'
      ? (payload.phaseMapping as Record<string, string>)
      : undefined;
  if (dryRun) {
    if (tasks)
      results.push({
        kind: 'task',
        target: 'tasks',
        action: 'update',
        ok: true,
      });
    if (phases)
      results.push({
        kind: 'phase',
        target: 'phaseMapping',
        action: 'update',
        ok: true,
      });
  } else {
    try {
      if (tasks) {
        await modelRouter.setTasks(tasks, fallbacks);
        results.push({
          kind: 'task',
          target: 'tasks',
          action: 'update',
          ok: true,
        });
      } else if (fallbacks) {
        await modelRouter.setTasks({} as never, fallbacks);
        results.push({
          kind: 'task',
          target: 'fallbacks',
          action: 'update',
          ok: true,
        });
      }
    } catch (err) {
      results.push({
        kind: 'task',
        target: 'tasks',
        action: 'update',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (phases) {
      try {
        await modelRouter.setPhaseMapping(phases as never);
        results.push({
          kind: 'phase',
          target: 'phaseMapping',
          action: 'update',
          ok: true,
        });
      } catch (err) {
        results.push({
          kind: 'phase',
          target: 'phaseMapping',
          action: 'update',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  if (!dryRun && results.some((r) => r.ok)) {
    try {
      const { ModelRegistry } = await import('../models/ModelRegistry.js');
      await ModelRegistry.getInstance().refreshDbPricing();
      await modelRouter.invalidateUuidCache();
      const { syncDBProvidersToRegistry } =
        await import('../providers/ProviderSyncService.js');
      await syncDBProvidersToRegistry();
    } catch {
      // non-fatal refresh
    }
  }
  const preview = {
    create: results.filter((r) => r.action === 'create').length,
    update: results.filter((r) => r.action === 'update').length,
    skip: results.filter((r) => r.action === 'skip').length,
  };
  return {
    schemaVersion: MODEL_CONFIG_SCHEMA_VERSION,
    dryRun,
    mode,
    preview,
    results,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  };
}

export async function handleExportModelConfig(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const data = await exportModelManagementConfig();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'exportConfig',
    });
    sendError(res, `导出模型配置失败: ${(err as Error).message}`, 500);
  }
}

export async function handleImportModelConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const dryRun = body.dryRun === true || body.preview === true;
    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    if (mode === 'replace' && body.confirmReplace !== true) {
      sendError(res, 'replace 模式需要显式 confirmReplace=true', 400);
      return;
    }
    const payload =
      body.config && typeof body.config === 'object'
        ? (body.config as Record<string, unknown>)
        : body;
    const result = await importModelManagementConfig(payload, { dryRun, mode });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'importConfig',
    });
    sendError(res, `导入模型配置失败: ${(err as Error).message}`, 400);
  }
}
