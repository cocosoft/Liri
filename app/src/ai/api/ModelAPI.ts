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
 * Custom Models 子域 REST API 处理器
 *
 * 路由前缀: /v1/models（自定义模型 CRUD + 批量导入）
 */

import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { modelPricingService } from '../models/ModelPricingService.js';
import type { UpsertPricingParams } from '../models/ModelPricingService.js';
import { collectOrphanModels } from '../models/orphanModels.js';
import { clearModelImageOverride } from '../models/modelImageLimits.js';
import { parseBody, sendJson, sendError } from './utils.js';

const logger = getLogger('ai:model-api');

/**
 * 模型 DB 写操作后即时重建 ProviderRegistry 的模型→Provider 映射，
 * 避免最长 5 秒依赖 TopologyWatcher 轮询导致即时路由失败/误路由。
 */
async function refreshProviderModelMappings(): Promise<void> {
  try {
    const { syncDBProvidersToRegistry } =
      await import('../providers/ProviderSyncService.js');
    await syncDBProvidersToRegistry();
  } catch (er) {
    logger.warning('同步模型→Provider 映射失败', {
      error: (er as Error).message,
    });
  }
}

export async function handleCreateCustomModel(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    logger.info('收到创建自定义模型请求', {
      modelId: body.modelId,
      displayName: body.displayName,
      providerId: body.providerId,
      capabilities: body.capabilities,
      billingMode: body.billingMode,
      pricePerRequest: body.pricePerRequest,
      contextWindow: body.contextWindow,
      maxOutputTokens: body.maxOutputTokens,
      isCustom: body.isCustom,
    });
    // modelPricingService 已通过顶部静态 import 引入
    const { ModelRegistry } = await import('../models/ModelRegistry.js');

    await modelPricingService.initialize();

    const modelId = body.modelId as string;
    if (!modelId) {
      logger.warn('创建自定义模型失败：modelId 为空', {
        displayName: body.displayName,
      });
      sendError(res, 'modelId 不能为空', 400);
      return;
    }

    // 创建模型定价记录
    const record = await modelPricingService.upsertPricing({
      modelId,
      displayName: body.displayName as string | undefined,
      providerId: body.providerId as string | undefined,
      contextWindow: (body.contextWindow as number) || 200000,
      maxOutputTokens: (body.maxOutputTokens as number) || 4096,
      maxPixels: (body.maxPixels as number) || undefined,
      capabilities: body.capabilities as string[] | undefined,
      inputCostPerMillion: (body.inputCostPerMillion as number) || 0,
      outputCostPerMillion: (body.outputCostPerMillion as number) || 0,
      cacheReadCostPerMillion:
        (body.cacheReadCostPerMillion as number) || undefined,
      cacheWriteCostPerMillion:
        (body.cacheWriteCostPerMillion as number) || undefined,
      billingMode: body.billingMode as UpsertPricingParams['billingMode'],
      pricePerRequest: (body.pricePerRequest as number) || undefined,
      timeBasedPricing:
        body.timeBasedPricing as UpsertPricingParams['timeBasedPricing'],
      pricingSource: 'manual', // 用户自建 = 手工配置，官方价格同步不覆盖
      // 用户手动添加 = 自定义模型（is_custom=1）；默认 true，显式传 false 才关闭
      isCustom: body.isCustom !== false,
    });
    logger.info('模型定价记录已创建/更新', {
      modelId,
      isCustom: body.isCustom !== false,
      pricingSource: 'manual',
      recordModelId: (record as { modelId?: string })?.modelId,
      recordIsCustom: (record as { isCustom?: boolean })?.isCustom,
    });

    // 在注册表中发现该模型
    const registry = ModelRegistry.getInstance();
    registry.discoverModel(modelId, {
      displayName: body.displayName as string | undefined,
      contextWindow: (body.contextWindow as number) || 200000,
      maxOutputTokens: (body.maxOutputTokens as number) || 4096,
    });
    logger.info('模型已注册到运行时注册表', {
      modelId,
      displayName: body.displayName,
    });
    // 刷新 ModelRegistry 定价缓存
    registry.refreshDbPricing().catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('refreshDbPricing 失败(registry)', {
        modelId,
        error: (er as Error).message,
      });
    });

    // 刷新 ModelRouter UUID 缓存
    const { modelRouter } = await import('../modelRouter.js');
    modelRouter.invalidateUuidCache().catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('invalidateUuidCache 失败', {
        modelId,
        error: (er as Error).message,
      });
    });
    await refreshProviderModelMappings();

    logger.info('创建自定义模型成功', { modelId });
    sendJson(res, { data: record }, 201);
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'createModel',
    });
    logger.warn('创建自定义模型失败（异常路径）', {
      error: (err as Error).message,
      stack: (err as Error).stack,
    });
    sendError(res, `创建模型失败: ${(err as Error).message}`, 500);
  }
}

/**
 * 批量导入定价参数：已有模型保留原 input/output 价格（避免导入重置为 0），
 * 新模型使用 0/0 并绑定到导入目标 Provider。
 */
export function buildBulkImportPricingParams(
  modelId: string,
  providerId: string | undefined,
  existing?: {
    inputCostPerMillion: number;
    outputCostPerMillion: number;
  }
): UpsertPricingParams {
  return {
    modelId,
    providerId,
    inputCostPerMillion: existing?.inputCostPerMillion ?? 0,
    outputCostPerMillion: existing?.outputCostPerMillion ?? 0,
  };
}

export async function handleBulkImportModels(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    // modelPricingService 已通过顶部静态 import 引入
    const { ModelRegistry } = await import('../models/ModelRegistry.js');

    await modelPricingService.initialize();

    const modelIds = body.modelIds as string[];
    const providerId = body.providerId as string | undefined;
    if (!Array.isArray(modelIds) || modelIds.length === 0) {
      sendError(res, 'modelIds 不能为空', 400);
      return;
    }

    let imported = 0;
    for (const modelId of modelIds) {
      if (typeof modelId !== 'string') continue;
      const existing = await modelPricingService.getPricing(modelId);
      await modelPricingService.upsertPricing(
        buildBulkImportPricingParams(modelId, providerId, existing)
      );
      const registry = ModelRegistry.getInstance();
      registry.discoverModel(modelId, {
        contextWindow: 200000,
        maxOutputTokens: 4096,
      });
      imported++;
    }

    // 刷新 ModelRegistry 定价缓存
    const registry = ModelRegistry.getInstance();
    registry.refreshDbPricing().catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('refreshDbPricing 失败(registry)', {
        error: (er as Error).message,
      });
    });

    // 刷新 ModelRouter UUID 缓存
    const { modelRouter } = await import('../modelRouter.js');
    modelRouter.invalidateUuidCache().catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('invalidateUuidCache 失败', {
        error: (er as Error).message,
      });
    });
    await refreshProviderModelMappings();

    sendJson(res, { data: { imported } }, 201);
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'bulkImportModels',
    });
    sendError(res, `批量导入失败: ${(err as Error).message}`, 500);
  }
}

export async function handleToggleModel(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]); // UUID
  try {
    await modelPricingService.initialize();
    const result = await modelPricingService.toggleModelById(id);
    if (result === null) {
      sendError(res, '模型不存在', 404);
      return;
    }
    // 刷新 ModelRegistry 定价缓存
    const { ModelRegistry } = await import('../models/ModelRegistry.js');
    ModelRegistry.getInstance()
      .refreshDbPricing()
      .catch((er: unknown) => {
        // @ignore-catch: 非关键缓存刷新
        logger.warning('refreshDbPricing 失败', {
          error: (er as Error).message,
        });
      });
    // 刷新 ModelRouter UUID 缓存
    const { modelRouter } = await import('../modelRouter.js');
    modelRouter.invalidateUuidCache().catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('invalidateUuidCache 失败', {
        error: (er as Error).message,
      });
    });
    sendJson(res, {
      data: { id, modelId: result.modelId, enabled: result.enabled },
    });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'toggleModel',
    });
    sendError(res, `切换模型状态失败: ${(err as Error).message}`, 500);
  }
}

/**
 * N-59 后续（2026-09-20）：列出"供应商已被删除"的模型（孤儿）。
 *
 * 这类模型因**无匹配供应商**不会出现在 `GET /v1/models`（见 `handleListModels` 的
 * `if (!matchingProvider) continue`），用户在 UI 上看不到、无法重绑 ⇒ 单独提供只读端点，
 * 供模型管理页的「供应商缺失的模型」区块展示与重绑。
 *
 * 重绑使用**既有** `PUT /v1/models/:id { providerId }`（`handleUpdateModel` 已支持），
 * 启用使用既有 `POST /v1/models/:id/toggle`。
 */
export async function handleListOrphanModels(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const orphans = await collectOrphanModels();
    sendJson(res, { data: orphans });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'listOrphanModels',
    });
    sendError(res, `获取供应商缺失的模型失败: ${(err as Error).message}`, 500);
  }
}

/**
 * PUT /v1/models/:id — 更新模型信息（能力标签、显示名、定价等）。
 * 亦为"孤儿模型重绑"的入口：传 `providerId` 即可把模型重新绑定到现有供应商。
 */
export async function handleUpdateModel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]); // UUID
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    await modelPricingService.initialize();
    const existing = await modelPricingService.getPricingById(id);
    if (!existing) {
      sendError(res, '模型不存在', 404);
      return;
    }

    const params: UpsertPricingParams = {
      modelId: existing.modelId,
      inputCostPerMillion: existing.inputCostPerMillion ?? 0,
      outputCostPerMillion: existing.outputCostPerMillion ?? 0,
      providerId: existing.providerId,
    };
    if (body.capabilities !== undefined)
      params.capabilities = body.capabilities as string[];
    if (body.displayName !== undefined)
      params.displayName = body.displayName as string;
    if (body.providerId !== undefined)
      params.providerId = body.providerId as string;
    if (body.contextWindow !== undefined)
      params.contextWindow = body.contextWindow as number;
    if (body.maxOutputTokens !== undefined)
      params.maxOutputTokens = body.maxOutputTokens as number;
    if (body.maxPixels !== undefined)
      params.maxPixels = body.maxPixels as number;
    if (body.inputCostPerMillion !== undefined)
      params.inputCostPerMillion = body.inputCostPerMillion as number;
    if (body.outputCostPerMillion !== undefined)
      params.outputCostPerMillion = body.outputCostPerMillion as number;
    if (body.cacheReadCostPerMillion !== undefined)
      params.cacheReadCostPerMillion = body.cacheReadCostPerMillion as number;
    if (body.cacheWriteCostPerMillion !== undefined)
      params.cacheWriteCostPerMillion = body.cacheWriteCostPerMillion as number;
    if (body.billingMode !== undefined)
      params.billingMode =
        body.billingMode as UpsertPricingParams['billingMode'];
    if (body.pricePerRequest !== undefined)
      params.pricePerRequest = body.pricePerRequest as number;
    if (body.timeBasedPricing !== undefined)
      params.timeBasedPricing =
        body.timeBasedPricing as UpsertPricingParams['timeBasedPricing'];
    if (body.pricingSource !== undefined)
      params.pricingSource = body.pricingSource as string;
    else if (
      // 更新了任何价格字段即视为手工配置，官方价格同步不再覆盖
      [
        'inputCostPerMillion',
        'outputCostPerMillion',
        'cacheReadCostPerMillion',
        'cacheWriteCostPerMillion',
        'billingMode',
        'pricePerRequest',
        'timeBasedPricing',
      ].some((f) => body[f] !== undefined)
    ) {
      params.pricingSource = 'manual';
    }

    const record = await modelPricingService.upsertPricing(params);

    // 刷新 ModelRegistry 定价缓存
    const { ModelRegistry } = await import('../models/ModelRegistry.js');
    ModelRegistry.getInstance()
      .refreshDbPricing()
      .catch((er: unknown) => {
        logger.warning('refreshDbPricing 失败', {
          error: (er as Error).message,
        });
      });

    // 刷新 ModelRouter UUID 缓存
    const { modelRouter } = await import('../modelRouter.js');
    await modelRouter.invalidateUuidCache().catch((er: unknown) => {
      logger.warning('invalidateUuidCache 失败', {
        error: (er as Error).message,
      });
    });
    await refreshProviderModelMappings();

    sendJson(res, { data: record });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'updateModel',
    });
    sendError(res, `更新模型失败: ${(err as Error).message}`, 500);
  }
}

/**
 * 删除模型后的统一级联清理（/v1/models/:id 与 /v1/pricing/:modelId 共用）：
 * 清图片预算 override、刷新 ModelRegistry 定价缓存、ModelRouter UUID 缓存与任务/当前/阶段引用。
 * 每项独立容错（失败仅 warning），不阻断删除结果响应。
 */
export async function cleanupDeletedModelArtifacts(model: {
  id: string;
  modelId: string;
}): Promise<void> {
  try {
    clearModelImageOverride(model.modelId);
  } catch (err) {
    logger.warning('清理模型图片预算 override 失败', {
      modelId: model.modelId,
      error: (err as Error).message,
    });
  }
  const { ModelRegistry } = await import('../models/ModelRegistry.js');
  await ModelRegistry.getInstance()
    .refreshDbPricing()
    .catch((er: unknown) => {
      // @ignore-catch: 非关键缓存刷新
      logger.warning('refreshDbPricing 失败', {
        error: (er as Error).message,
      });
    });
  const { modelRouter } = await import('../modelRouter.js');
  await modelRouter.invalidateUuidCache().catch((er: unknown) => {
    // @ignore-catch: 非关键缓存刷新
    logger.warning('invalidateUuidCache 失败', {
      error: (er as Error).message,
    });
  });
  await modelRouter.cleanupTaskRef(model.id).catch((er: unknown) => {
    // @ignore-catch: 非关键清理
    logger.warning('cleanupTaskRef 失败', {
      error: (er as Error).message,
    });
  });
  await refreshProviderModelMappings();
}

export async function handleDeleteModel(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]); // UUID
  try {
    await modelPricingService.initialize();
    const existing = await modelPricingService.getPricingById(id);
    if (!existing) {
      sendError(res, '模型不存在', 404);
      return;
    }
    const ok = await modelPricingService.deleteModelById(id);
    if (!ok) {
      sendError(res, '模型不存在', 404);
      return;
    }
    await cleanupDeletedModelArtifacts(existing);
    sendJson(res, { success: true });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'deleteModel',
    });
    sendError(res, `删除模型失败: ${(err as Error).message}`, 500);
  }
}

/**
 * POST /v1/models/pricing/sync — 同步官方价格到 model_registry
 */
export async function handleSyncOfficialPricing(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { applyOfficialPricing } =
      await import('../config/official-pricing.js');
    const updated = await applyOfficialPricing();
    sendJson(res, { data: { updated } });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'syncOfficialPricing',
    });
    sendError(res, `同步官方价格失败: ${(err as Error).message}`, 500);
  }
}
