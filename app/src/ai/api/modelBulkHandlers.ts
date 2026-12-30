/**
 * #528：模型列表批量操作（启用/停用/删除/改价），逐项独立执行与失败明细。
 * POST /v1/models/bulk
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { modelPricingService } from '../models/ModelPricingService.js';
import { parseBody, sendError } from './utils.js';
import { cleanupDeletedModelArtifacts } from './ModelAPI.js';

export type BulkModelAction =
  | 'enable'
  | 'disable'
  | 'delete'
  | 'pricing'
  | 'update-pricing';

export interface BulkModelResultItem {
  id?: string;
  modelId?: string;
  ok: boolean;
  error?: string;
}

export interface BulkModelOperationResult {
  results: BulkModelResultItem[];
  succeeded: number;
  failed: number;
}

export interface BulkModelOperationInput {
  ids?: unknown;
  modelIds?: unknown;
  action?: unknown;
  enabled?: unknown;
  pricing?: unknown;
  payload?: unknown;
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .map((v) => v.trim())
    ),
  ];
}

export async function performBulkModelOperations(
  input: BulkModelOperationInput
): Promise<BulkModelOperationResult> {
  const action = String(input.action ?? '').toLowerCase();
  const requestedIds = [
    ...toStringList(input.ids),
    ...toStringList(input.modelIds),
  ];
  const targets = [...new Set(requestedIds)];
  const pricingPatch =
    (input.pricing && typeof input.pricing === 'object'
      ? (input.pricing as Record<string, unknown>)
      : input.payload && typeof input.payload === 'object'
        ? (input.payload as Record<string, unknown>)
        : {}) ?? {};

  await modelPricingService.initialize();
  const results: BulkModelResultItem[] = [];

  for (const id of targets) {
    let existing: Awaited<
      ReturnType<typeof modelPricingService.getPricingById>
    >;
    try {
      existing =
        (await modelPricingService.getPricingById(id)) ??
        (await modelPricingService.getPricing(id));
    } catch (err) {
      results.push({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!existing) {
      results.push({ id, ok: false, error: '模型不存在' });
      continue;
    }
    const modelId = existing.modelId;
    try {
      if (action === 'delete') {
        const ok = await modelPricingService.deleteModelById(existing.id);
        if (!ok) {
          results.push({
            id: existing.id,
            modelId,
            ok: false,
            error: '模型不存在',
          });
          continue;
        }
        await cleanupDeletedModelArtifacts({ id: existing.id, modelId });
        results.push({ id: existing.id, modelId, ok: true });
        continue;
      }
      if (action === 'enable' || action === 'disable') {
        const desired = action === 'enable';
        if (Boolean(existing.enabled) !== desired) {
          const toggled = await modelPricingService.toggleModelById(
            existing.id
          );
          if (!toggled) {
            results.push({
              id: existing.id,
              modelId,
              ok: false,
              error: '模型不存在',
            });
            continue;
          }
        }
        results.push({ id: existing.id, modelId, ok: true });
        continue;
      }
      if (action === 'pricing' || action === 'update-pricing') {
        const updatedParams: Parameters<
          typeof modelPricingService.upsertPricing
        >[0] = {
          modelId: existing.modelId,
          inputCostPerMillion: existing.inputCostPerMillion ?? 0,
          outputCostPerMillion: existing.outputCostPerMillion ?? 0,
          providerId: existing.providerId,
          ...pricingPatch,
        } as Parameters<typeof modelPricingService.upsertPricing>[0];
        const priceFields = [
          'inputCostPerMillion',
          'outputCostPerMillion',
          'cacheReadCostPerMillion',
          'cacheWriteCostPerMillion',
          'billingMode',
          'pricePerRequest',
          'timeBasedPricing',
        ];
        if (
          !('pricingSource' in pricingPatch) &&
          priceFields.some((f) => pricingPatch[f] !== undefined)
        ) {
          (updatedParams as unknown as Record<string, unknown>).pricingSource =
            'manual';
        }
        await modelPricingService.upsertPricing(updatedParams);
        results.push({ id: existing.id, modelId, ok: true });
        continue;
      }
      results.push({
        id: existing.id,
        modelId,
        ok: false,
        error: `不支持的批量操作: ${action || '(空)'}`,
      });
    } catch (err) {
      results.push({
        id: existing.id,
        modelId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (results.some((r) => r.ok)) {
    try {
      const { ModelRegistry } = await import('../models/ModelRegistry.js');
      await ModelRegistry.getInstance().refreshDbPricing();
      const { modelRouter } = await import('../modelRouter.js');
      await modelRouter.invalidateUuidCache();
      const { syncDBProvidersToRegistry } =
        await import('../providers/ProviderSyncService.js');
      await syncDBProvidersToRegistry();
    } catch {
      // 缓存刷新失败不覆盖批量操作结果
    }
  }

  return {
    results,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  };
}

export async function handleBulkModelOperations(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as BulkModelOperationInput;
    const ids = [...toStringList(body.ids), ...toStringList(body.modelIds)];
    if (ids.length === 0) {
      sendError(res, '批量操作必须提供非空的 ids 或 modelIds', 400);
      return;
    }
    const action = String(body.action ?? '').toLowerCase();
    if (
      !['enable', 'disable', 'delete', 'pricing', 'update-pricing'].includes(
        action
      )
    ) {
      sendError(res, `不支持的批量操作: ${action || '(空)'}`, 400);
      return;
    }
    const result = await performBulkModelOperations(body);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'bulkModelOperations',
    });
    sendError(res, `批量操作失败: ${(err as Error).message}`, 500);
  }
}
