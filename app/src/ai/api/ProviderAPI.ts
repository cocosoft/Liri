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
 * Providers 子域 REST API 处理器
 *
 * 路由前缀: /v1/providers
 */

import type http from 'http';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { handleError, AppError, ErrorCategory } from '@openliri/infra/error';
import {
  parseBody,
  sendJson,
  sendError,
  parsePaginationParams,
} from './utils.js';
import type {
  ProviderRecord,
  CreateProviderParams,
  UpdateProviderParams,
} from '../providers/ProviderManager.js';
import {
  validateProviderCreatePayload,
  validateProviderUpdatePayload,
} from './providerPayloadValidation.js';
import {
  getCredentialStore,
  CRED_STORED_MARKER,
} from '../credentials/CredentialStore.js';
import { broadcastEvent } from '@modules/infrastructure';

/** 掩码常量：已配置凭据时不泄露任何密钥字符 */
const MASKED_KEY = '••••••••';

/** Provider 写接口错误状态码映射（Issue #886）：校验错误 400、stale write 409、其它 500 */
export function mapProviderWriteErrorStatus(err: unknown): number {
  if (err instanceof AppError) {
    if (err.code === 'PROVIDER_STALE_WRITE') return 409;
    if (err.category === ErrorCategory.VALIDATION) return 400;
  }
  return 500;
}

/** 广播 Provider 拓扑变更（对齐 dsh llm/adapters-updated，前端订阅刷新） */
function notifyProvidersChanged(action: string, providerId: string): void {
  try {
    broadcastEvent('providers:changed', { action, providerId });
  } catch {
    // @ignore-catch: SSE 不可用不影响写操作结果
  }
}

/** 解析 Provider 的真实 API Key（P0 凭据迁移：DB 占位 → CredentialStore） */
function resolveRealApiKey(p: ProviderRecord): string {
  return p.apiKey === CRED_STORED_MARKER
    ? getCredentialStore().get(p.id) || ''
    : p.apiKey || '';
}

/** 脱敏 Provider 记录：不向客户端泄露明文密钥/自定义 header 值，附状态标记 */
function sanitizeProvider(p: ProviderRecord): Omit<
  ProviderRecord,
  'headers'
> & {
  hasKey: boolean;
  hasHeaders: boolean;
  headerKeys?: string[];
} {
  const realKey = resolveRealApiKey(p);
  const { headers, ...rest } = p;
  const headerKeys = headers ? Object.keys(headers) : [];
  return {
    ...rest,
    apiKey: realKey ? MASKED_KEY : undefined,
    hasKey: !!realKey,
    hasHeaders: headerKeys.length > 0,
    ...(headerKeys.length > 0 ? { headerKeys } : {}),
  };
}

export async function handleListProviders(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const providers = await providerManager.listProviders();
    sendJson(res, { data: providers.map(sanitizeProvider) });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'listProviders',
    });
    sendError(res, `获取供应商列表失败: ${(err as Error).message}`, 500);
  }
}

export async function handleGetProvider(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const p = await providerManager.getProvider(id);
    if (!p) {
      sendError(res, '供应商不存在', 404);
      return;
    }
    sendJson(res, { data: sanitizeProvider(p) });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getProvider',
    });
    sendError(res, `获取供应商失败: ${(err as Error).message}`, 500);
  }
}

/**
 * 将 POST /v1/providers 请求体映射为创建参数。
 * 表单/预设中的 requiresAuth、category、isActive、sortIndex 必须透传，
 * 否则本地免鉴权 Provider 会被存成 requires_auth=1。
 */
export function toCreateProviderParams(
  body: Record<string, unknown>
): CreateProviderParams {
  return {
    name: body.name as string,
    providerType:
      (body.providerType as CreateProviderParams['providerType']) || 'custom',
    baseUrl: body.baseUrl as string,
    apiKey: body.apiKey as string | undefined,
    modelsUrl: body.modelsUrl as string | undefined,
    headers: body.headers as Record<string, string> | undefined,
    isActive: body.isActive as boolean | undefined,
    sortIndex: body.sortIndex as number | undefined,
    notes: body.notes as string | undefined,
    icon: body.icon as string | undefined,
    iconColor: body.iconColor as string | undefined,
    requiresAuth: body.requiresAuth as boolean | undefined,
    category: body.category as CreateProviderParams['category'],
  };
}

export async function handleAddProvider(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await parseBody(req);
    const validation = validateProviderCreatePayload(body);
    if (!validation.ok) {
      sendError(res, validation.message, 400);
      return;
    }
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const created = await providerManager.createProvider({
      ...validation.payload,
      providerType: (validation.payload.providerType ||
        'custom') as CreateProviderParams['providerType'],
      apiKey: validation.payload.apiKey ?? undefined,
    } as CreateProviderParams);

    // 实时间步到 ProviderRegistry
    const { registerProviderFromDB } =
      await import('../providers/ProviderSyncService.js');
    await registerProviderFromDB(created.id);
    notifyProvidersChanged('create', created.id);

    sendJson(res, { data: sanitizeProvider(created) }, 201);
  } catch (err) {
    const status = mapProviderWriteErrorStatus(err);
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'createProvider',
    });
    sendError(res, `添加供应商失败: ${(err as Error).message}`, status);
  }
}

export async function handleUpdateProvider(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);
  try {
    const body = await parseBody(req);
    const validation = validateProviderUpdatePayload(body);
    if (!validation.ok) {
      sendError(res, validation.message, 400);
      return;
    }
    const { expectedRevision, ...rest } = validation.payload;
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const updated = await providerManager.updateProvider(id, {
      ...rest,
      expectedRevision,
    } as UpdateProviderParams);
    if (!updated) {
      sendError(res, '供应商不存在', 404);
      return;
    }

    // 实时间步到 ProviderRegistry（配置变更后重新注册）
    const { registerProviderFromDB } =
      await import('../providers/ProviderSyncService.js');
    await registerProviderFromDB(id);
    notifyProvidersChanged('update', id);

    sendJson(res, { data: sanitizeProvider(updated) });
  } catch (err) {
    const status = mapProviderWriteErrorStatus(err);
    if (status === 409) {
      // D9 乐观并发：stale write 冲突 → 409，前端提示刷新
      sendError(res, (err as Error).message, 409);
      return;
    }
    if (status === 400) {
      sendError(res, (err as Error).message, 400);
      return;
    }
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'updateProvider',
    });
    sendError(res, `更新供应商失败: ${(err as Error).message}`, 500);
  }
}

export async function handleDeleteProvider(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();

    // N-59（2026-09-20）：删除前取**强绑定**该供应商的模型清单（删除时会被级联停用），
    // 随响应返回，供调用方提示"已同时停用 N 个模型"。
    const { modelPricingService } =
      await import('../models/ModelPricingService.js');
    await modelPricingService.initialize();
    const disabledModels = (await modelPricingService.getModelsByProviderId(id))
      .filter((m) => m.enabled)
      .map((m) => m.displayName || m.modelId);

    const ok = await providerManager.deleteProvider(id);
    if (!ok) {
      sendError(res, '供应商不存在', 404);
      return;
    }
    // DB 删除成功后再注销运行时实例（失败路径不得提前移除仍在 DB 的 Provider）
    const { unregisterProviderFromRegistry } =
      await import('../providers/ProviderSyncService.js');
    unregisterProviderFromRegistry(id);
    notifyProvidersChanged('delete', id);
    sendJson(res, { success: true, disabledModels });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'deleteProvider',
    });
    sendError(res, `删除供应商失败: ${(err as Error).message}`, 500);
  }
}

export async function handleToggleProvider(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const p = await providerManager.getProvider(id);
    if (!p) {
      sendError(res, '供应商不存在', 404);
      return;
    }
    const newActive = !p.isActive;
    const updated = await providerManager.toggleProvider(id, newActive);

    // 实时间步：激活→注册，停用→注销
    const { registerProviderFromDB, unregisterProviderFromRegistry } =
      await import('../providers/ProviderSyncService.js');
    if (newActive) {
      await registerProviderFromDB(id);
    } else {
      unregisterProviderFromRegistry(id);
    }
    notifyProvidersChanged(newActive ? 'enable' : 'disable', id);

    sendJson(res, { data: updated ? sanitizeProvider(updated) : undefined });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'toggleProvider',
    });
    sendError(res, `切换供应商状态失败: ${(err as Error).message}`, 500);
  }
}

export async function handleProviderStats(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const stats = await providerManager.getProviderStats();
    const providers = await providerManager.listProviders();
    sendJson(res, {
      data: {
        stats,
        total: providers.length,
        active: providers.filter((p) => p.isActive).length,
      },
    });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getProviderStats',
    });
    sendError(res, `获取统计失败: ${(err as Error).message}`, 500);
  }
}

export async function handleProviderTest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    const { testEndpoints } = await import('../providers/SpeedTestService.js');
    await providerManager.initialize();
    const p = await providerManager.getProvider(id);
    if (!p) {
      sendError(res, '供应商不存在', 404);
      return;
    }
    const apiKey = resolveRealApiKey(p);
    if (p.requiresAuth && !apiKey) {
      sendError(res, '供应商需要 API Key 但未设置', 400);
      return;
    }
    const results = await testEndpoints([p.baseUrl]);
    sendJson(res, { data: { provider: p.name, results } });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'testProvider',
    });
    sendError(res, `测速失败: ${(err as Error).message}`, 500);
  }
}

export async function handleProviderModels(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  const id = decodeURIComponent(match![1]);

  // 解析分页参数
  const url = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
  const { page, pageSize } = parsePaginationParams(url.searchParams, {
    page: 1,
    pageSize: 50,
  });
  const search = url.searchParams.get('search') || undefined;

  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    const { fetchModels, isLocalProvider } =
      await import('../providers/ModelFetcher.js');
    await providerManager.initialize();
    const p = await providerManager.getProvider(id);
    if (!p) {
      sendError(res, '供应商不存在', 404);
      return;
    }

    // 本地供应商跳过 API Key 校验
    // 云供应商需要 API Key（除非 requiresAuth 为 false）
    const isLocal = isLocalProvider(p.providerType);
    const realKey = resolveRealApiKey(p);
    if (!isLocal && p.requiresAuth && !realKey) {
      sendError(res, '供应商需要 API Key 但未设置', 400);
      return;
    }

    const apiKey = p.requiresAuth ? realKey : '';
    // 传递 providerType 和分页参数到 fetchModels
    const result = await fetchModels(
      p.baseUrl,
      apiKey,
      p.modelsUrl,
      p.providerType,
      {
        page,
        pageSize,
        search,
      }
    );
    sendJson(res, result);
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'fetchProviderModels',
    });
    sendError(res, `获取模型列表失败: ${(err as Error).message}`, 500);
  }
}
