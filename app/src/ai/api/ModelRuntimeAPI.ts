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
 * Model Runtime 子域 REST API 处理器
 *
 * 路由前缀: /v1/models（运行时：列表/测试/当前/切换/任务分工/阶段映射/默认模型）
 * 以及 /v1/skills/system/:id/files/content（系统技能文件内容）
 */

import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { deriveModelType } from '../models/types';
import { trackUsage } from '@modules/ai';
import { getModelCapabilities } from '../models/ModelConfigs';
import { modelPricingService } from '../models/ModelPricingService.js';
import type { AIProvider } from '../providers/AIProvider.js';
import { parseBody, sendJson, sendError } from './utils.js';
// 2026-12-12（P2）：5xx 错误载荷改由统一构造点产出（原实现手写 writeHead + JSON.stringify，
// 形态与本文件 4xx 的 `{ error: { message, type } }` 不一致）。
// 经模块 barrel 出口导入（R03-002：`infrastructure` 的规范入口是 `@modules/infrastructure`，
// 直连 `infrastructure/http/handlers/*` 属子目录导入）。
import { sendApiError } from '@modules/infrastructure';

/**
 * GET /v1/models — 模型列表（DB 驱动）
 */
export async function handleListModels(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('model.list', {});

  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const providerManager = getProviderManager();
    // modelPricingService 已通过顶部静态 import 引入
    await providerManager.initialize();
    await modelPricingService.initialize();

    const { syncDBProvidersToRegistry } =
      await import('../providers/ProviderSyncService.js');
    await syncDBProvidersToRegistry();

    const providers = await providerManager.listProviders();
    const pricingList = await modelPricingService.getAllPricing();
    const pricingByModel = new Map(
      pricingList.map(
        (pr: {
          modelId: string;
          providerId?: string;
          displayName: string;
          enabled: boolean;
          inputCostPerMillion: number;
          outputCostPerMillion: number;
          cacheReadCostPerMillion: number;
          cacheWriteCostPerMillion: number;
          maxPixels?: number;
          billingMode?: string;
          pricePerRequest?: number;
          timeBasedPricing?: unknown[];
          pricingSource?: string;
          providerType?: string;
        }) => [pr.modelId, pr]
      )
    );

    const models: Array<{
      id: string; // UUID
      modelId: string; // 模型名
      name: string;
      provider: string;
      providerId: string;
      type: string;
      context_length: number;
      /** DB 原始能力数组（编辑弹窗据此展示/保存，禁止前端按 type 反推） */
      capabilities: string[];
      maxOutputTokens: number;
      enabled: boolean;
      requiresAuth: boolean;
      /** 生图单张最大像素数（0/缺省 = 未配置） */
      maxPixels?: number;
      pricing?: {
        inputPer1M: number;
        outputPer1M: number;
        cacheReadPer1M?: number;
        cacheWritePer1M?: number;
        billingMode?: string;
        pricePerRequest?: number;
        timeBasedPricing?: unknown[];
        pricingSource?: string;
      };
    }> = [];

    const { providerRegistry } =
      await import('../providers/ProviderRegistry.js');

    for (const pr of pricingList) {
      let matchingProvider:
        | {
            id: string;
            name: string;
            requiresAuth: boolean;
            isActive: boolean;
          }
        | undefined;

      // 1. 优先匹配 DB 已配置的 Provider（ProviderManager.listProviders）
      if (pr.providerId) {
        matchingProvider = providers.find((p) => p.id === pr.providerId);
        // 兼容 model_registry.provider_id 存 provider_type（如 'deepseek'）的场景：
        // 按 provider_type 匹配 ai_providers 记录，保证数出同源下模型可见可管理
        if (!matchingProvider) {
          matchingProvider = providers.find(
            (p) => p.providerType === pr.providerId
          );
        }
      } else {
        const modelProvider = providerRegistry.getByModel(pr.modelId);
        if (modelProvider) {
          matchingProvider = providers.find((p) => p.id === modelProvider.id);
        }
      }

      // 2. DB 未匹配时回退到运行时已注册的 Provider：
      //    环境变量等未落库的 Provider 也能让模型在列表中可见、可管理（数出同源兼容）
      if (!matchingProvider) {
        let runtimeProvider: AIProvider | undefined;
        if (pr.providerId) {
          try {
            // get() 找不到会抛 AppError，属正常"未注册"分支，回退到按模型名查找
            runtimeProvider = providerRegistry.get(pr.providerId);
          } catch {
            runtimeProvider = undefined;
          }
        }
        if (!runtimeProvider) {
          runtimeProvider = providerRegistry.getByModel(pr.modelId);
        }
        if (runtimeProvider) {
          matchingProvider = {
            id: runtimeProvider.id,
            name: runtimeProvider.displayName,
            requiresAuth: true,
            isActive: true,
          };
        }
      }
      const caps =
        pr.capabilities && pr.capabilities.length > 0
          ? pr.capabilities
          : getModelCapabilities(pr.modelId);
      // v7.1：类型推导收敛为共用函数（`deriveModelType`）—— 与角色模型校验同口径，避免两处漂移
      const modelType: string = deriveModelType(caps);

      // 仅当定价记录有匹配的活跃供应商时才纳入模型列表
      // 避免 YAML 种子数据在不配置供应商时被当作可用模型展示
      if (!matchingProvider || !matchingProvider.isActive) continue;

      models.push({
        id: pr.id, // UUID
        modelId: pr.modelId, // 模型名（新增）
        name: pr.displayName || pr.modelId,
        provider: matchingProvider.name,
        providerId: matchingProvider.id,
        requiresAuth: matchingProvider.requiresAuth,
        type: modelType,
        context_length: pr.contextWindow,
        capabilities: pr.capabilities ?? [],
        maxOutputTokens: pr.maxOutputTokens,
        enabled:
          pr.enabled !== undefined ? pr.enabled : matchingProvider.isActive,
        ...(pr.maxPixels ? { maxPixels: pr.maxPixels } : {}),
        pricing: {
          inputPer1M: pr.inputCostPerMillion,
          outputPer1M: pr.outputCostPerMillion,
          cacheReadPer1M: pr.cacheReadCostPerMillion || undefined,
          cacheWritePer1M: pr.cacheWriteCostPerMillion || undefined,
          billingMode: pr.billingMode || 'token',
          pricePerRequest: pr.pricePerRequest || undefined,
          timeBasedPricing: pr.timeBasedPricing || undefined,
          pricingSource: pr.pricingSource || undefined,
        },
      });
    }

    // 不返回 mock 数据。若无活跃供应商对应的模型，返回空列表，
    // 前端据此引导用户前往配置页面。

    otel.endSpanSafe(span, SpanStatusCode.OK);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ object: 'list', data: models }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'listModels',
    });
    otel.endSpanSafe(span, SpanStatusCode.ERROR, (err as Error).message);
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `获取模型列表失败: ${(err as Error).message}`,
    });
  }
}

/**
 * GET /v1/skills/system/:id/files/content — 系统技能文件内容
 */
export async function handleSystemSkillFileContent(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  try {
    const skillId = match?.[1] || '';
    const urlObj = new URL(req.url!, `http://${req.headers.host}`);
    const filePath = urlObj.searchParams.get('path');
    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'path 参数必填' } }));
      return;
    }

    const { readFile } = await import('fs/promises');
    const { existsSync } = await import('fs');
    const { resolveProjectRoot, resolvePyappHome } =
      await import('@openliri/infra/environment');
    const pathMod = await import('path');

    const candidateDirs = [
      pathMod.join(
        resolveProjectRoot(),
        'app',
        'src',
        'builtin',
        'skills',
        decodeURIComponent(skillId)
      ),
      pathMod.join(resolvePyappHome(), 'skills', decodeURIComponent(skillId)),
    ];

    let skillDir = '';
    for (const dir of candidateDirs) {
      if (existsSync(pathMod.join(dir, 'SKILL.md'))) {
        skillDir = dir;
        break;
      }
    }

    if (!skillDir) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: '技能未找到' } }));
      return;
    }

    const fullPath = pathMod.join(skillDir, filePath);
    if (!existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: '文件不存在' } }));
      return;
    }

    const content = await readFile(fullPath, 'utf-8');
    const ext = pathMod.extname(fullPath).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.md': 'text/markdown',
      '.txt': 'text/plain',
      '.json': 'application/json',
      '.ts': 'text/typescript',
      '.tsx': 'text/typescript',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.html': 'text/html',
    };
    res.writeHead(200, {
      'Content-Type': `${mimeTypes[ext] || 'text/plain'}; charset=utf-8`,
    });
    res.end(content);
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getSkillFileContent',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取文件失败',
    });
  }
}

/** 模型连通性测试 Provider 定位所需的最小注册表接口 */
export interface ModelTestProviderLookup {
  has(id: string): boolean;
  get(id: string): AIProvider;
  getByType(providerType: string): AIProvider | undefined;
  getByModel(model: string): AIProvider | undefined;
}

/**
 * 解析模型连通性测试要使用的 Provider。
 *
 * 兼容四种输入形态：
 *   1. DB Provider UUID → 注册表 key `db:<uuid>`；
 *   2. 直接 id（legacy / 环境变量注册）；
 *   3. providerType → `getByType` 类型别名；
 *   4. 仅 modelId → `getByModel` 模型→Provider 映射。
 */
export function resolveModelTestProvider(
  providerId: string | undefined,
  modelId: string | undefined,
  registry: ModelTestProviderLookup
): AIProvider | undefined {
  if (providerId) {
    const dbKey = `db:${providerId}`;
    if (registry.has(dbKey)) return registry.get(dbKey);
    if (registry.has(providerId)) return registry.get(providerId);
    const byType = registry.getByType(providerId);
    if (byType) return byType;
  }
  if (modelId) return registry.getByModel(modelId);
  return undefined;
}

/**
 * POST /v1/models/test — 测试模型连接
 */
export async function handleTestModel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, string>;
    const { modelId, providerId } = body;

    const { syncDBProvidersToRegistry } =
      await import('../providers/ProviderSyncService.js');
    await syncDBProvidersToRegistry();

    const { providerRegistry } =
      await import('../providers/ProviderRegistry.js');
    const provider = resolveModelTestProvider(
      providerId,
      modelId,
      providerRegistry
    );

    if (!provider) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: {
            message: `Provider ${providerId ?? modelId ?? ''} 未找到`,
          },
        })
      );
      return;
    }

    const _trackStart = Date.now();
    const result = await provider.chat([{ role: 'user', content: 'ping' }], {
      model: modelId,
      maxTokens: 10,
    });

    trackUsage(result, {
      model: modelId,
      providerId: providerId,
      latencyMs: Date.now() - _trackStart,
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, response: result }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'testModel',
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, error: (err as Error).message }));
  }
}

/**
 * GET /v1/models/current — 获取当前模型信息
 */
export async function handleGetCurrentModel(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl.js');
    const { resolveModelRoute, RouteKey } =
      await import('../router/resolveModelRoute.js');
    const { TASK_DEFINITIONS } = await import('../modelRouter.js');
    const { providerRegistry } =
      await import('../providers/ProviderRegistry.js');
    const { getTotalCostUSD } = await import('@openliri/infra/cost');

    const coreAPI = getCoreAPI();
    const lastDecision = coreAPI.getLastRouteDecision();
    const smartRouter = coreAPI.getSmartRouter();

    let routingMode: 'dynamic' | 'static' | 'off' = 'static';
    if (smartRouter?.isEnabled()) {
      routingMode = 'dynamic';
    } else if (smartRouter && !smartRouter.isEnabled()) {
      routingMode = 'off';
    }

    // 优先级：用户显式选择的模型 > 上次路由决策 > 静态路由解析
    // 用户通过状态栏/侧边栏切换模型时，handleSwitchModel 调 setModelName 存储
    // lastDecision 仅在聊天流式过程中设置，轮询时可能为空或指向旧模型
    const explicitModel = coreAPI.getModelName();
    const currentModel =
      explicitModel ||
      lastDecision?.model ||
      (await resolveModelRoute(RouteKey.CHAT));
    const defaultProviderId =
      lastDecision?.provider ?? providerRegistry.getDefaultProviderId() ?? '';

    // 查找当前模型的 UUID 并验证是否为聊天模型
    await modelPricingService.initialize();
    let currentRecord = currentModel
      ? await modelPricingService.getPricing(currentModel)
      : undefined;

    // 若当前模型为非聊天模型（如 Embedding），标记 isNonChat 让前端展示警告
    // 不再清空 currentRecord — 前端据此显示模型名 + 黄色警告而非空白
    const nonChatCaps = [
      'image_generation',
      'video_generation',
      'text_to_video',
      'image_to_video',
      'embedding',
      'text_to_speech',
      'speech_recognition',
      'reranking',
      'moderation',
      'image_editing',
    ];
    const isNonChat =
      currentRecord?.capabilities?.some((c) => nonChatCaps.includes(c)) ??
      false;

    const response = {
      modelId: currentRecord?.modelId || '',
      modelUuid: currentRecord?.id || '',
      provider: defaultProviderId,
      routerTier: lastDecision?.tier ?? null,
      routingMode,
      taskType: 'chat',
      costThisSession: getTotalCostUSD(),
      availableTasks: TASK_DEFINITIONS,
      isNonChat,
    };

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(response));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getCurrentModel',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}

/**
 * POST /v1/models/switch — 切换模型
 *
 * 查找 Provider 的正确链路：模型记录 → providerId → ProviderRegistry，
 * 而非从模型名猜测（getByModel 只适用于无 DB 记录的临时模型）。
 */
export async function handleSwitchModel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const rawModelId = body.modelId; // 可能是 UUID，也可能是模型名（会话 metadata.model 存模型名）
    const modelId = typeof rawModelId === 'string' ? rawModelId.trim() : '';
    if (!modelId) {
      sendError(res, 'modelId 不能为空', 400);
      return;
    }
    await modelPricingService.initialize();
    // 兼容两种标识：先按 UUID 查，查不到再按 model_id（模型名）查
    let record = await modelPricingService.getPricingById(modelId);
    if (!record?.modelId) {
      record = await modelPricingService.getPricing(modelId);
    }
    if (!record?.modelId) {
      sendError(res, '模型不存在', 404);
      return;
    }
    const modelName = record.modelId;
    if (record.enabled === false) {
      sendError(
        res,
        `模型 ${record.displayName || record.modelId} 已禁用，无法切换`,
        400
      );
      return;
    }

    const { providerRegistry } =
      await import('../providers/ProviderRegistry.js');
    const { modelRouter } = await import('../modelRouter.js');

    // 正确路径：从模型记录的 providerId 查找已注册的 Provider
    let resolvedProvider: AIProvider | undefined;
    if (record.providerId) {
      const { getRegistryId, registerProviderFromDB } =
        await import('../providers/ProviderSyncService.js');
      const registryId = getRegistryId(record.providerId);
      if (registryId && providerRegistry.has(registryId)) {
        resolvedProvider = providerRegistry.get(registryId);
      } else {
        // Provider 未同步到 Registry，实时同步
        await registerProviderFromDB(record.providerId);
        const syncedId = getRegistryId(record.providerId);
        if (syncedId) {
          resolvedProvider = providerRegistry.get(syncedId);
        }
      }
      // 兼容 model_registry.provider_id 存 provider_type（如 'deepseek'）的场景：
      // providerTypeToId 别名映射查找，与 handleListModels 的 providerType 匹配对齐（数出同源）。
      // 缺失时：模型在列表可见（list 按 providerType 匹配）但 switch 按 UUID 查不到 → 400 切换失败。
      if (!resolvedProvider) {
        resolvedProvider = providerRegistry.getByType(record.providerId);
      }
    }

    if (!resolvedProvider) {
      const msg = record.providerId
        ? `模型 ${modelName} 的供应商 (${record.providerId}) 未找到或未启用`
        : `模型 ${modelName} 缺少供应商绑定`;
      sendError(res, msg, 400);
      return;
    }

    // 持久化到 DB（current + default）统一存 UUID，同时更新 UUID→模型名 缓存
    // 先持久化成功再更新运行态，避免 DB 失败留下半更新状态
    await modelRouter.setCurrentModel(record.id, modelName);

    providerRegistry.setDefaultProvider(resolvedProvider.id);

    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl.js');
    getCoreAPI().setModelName(modelName);

    // data.modelId 统一返回 UUID（model_registry.id），前端 currentModelId 恒为 UUID
    sendJson(res, { data: { modelId: record.id, modelName } });
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'switchModel',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}

/**
 * GET /v1/models/tasks/definitions — 获取任务定义列表
 */
export async function handleGetTaskDefinitions(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const { TASK_DEFINITIONS } = await import('../modelRouter.js');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(TASK_DEFINITIONS));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getTaskDefinitions',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}

/**
 * GET /v1/models/tasks — 获取任务分工配置
 */
export async function handleGetTasks(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const { modelRouter } = await import('../modelRouter.js');
    const tasks = modelRouter.getTasks();
    await modelPricingService.initialize();
    const allModels = await modelPricingService.getAllPricing();
    const modelNames: Record<string, string> = {};
    for (const m of allModels) {
      if (m.id) modelNames[m.id] = m.displayName || m.modelId;
    }
    // N-46（2026-09-20）：透出每个任务的**配置来源**，便于前端/排查区分
    // "用户显式配置（chat 类 route 上优先于 SmartRouter 档位）" vs "系统播种（不覆盖档位）"。
    const { appModelConfigService } =
      await import('../models/AppModelConfigService.js');
    await appModelConfigService.initialize();
    const sources: Record<string, 'user' | 'seed'> = {};
    for (const taskType of Object.keys(tasks)) {
      const cfg = await appModelConfigService.getConfig(taskType);
      sources[taskType] = cfg?.source === 'user' ? 'user' : 'seed';
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ tasks, modelNames, sources }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getTasks',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}

/**
 * N-72：校验所需的最小依赖面 —— 便于单测**注入桩**（避免读真实 DB、避免 `mock.module`）。
 */
export interface TaskRoutingValidationDeps {
  getPricingById(
    id: string
  ): Promise<
    { displayName: string; providerId: string; enabled: boolean } | undefined
  >;
  getPricing(
    modelId: string
  ): Promise<
    { displayName: string; providerId: string; enabled: boolean } | undefined
  >;
  listProviders(): Promise<
    Array<{
      id?: string;
      providerType: string;
      name: string;
      isActive: boolean;
    }>
  >;
}

/**
 * P2-6（2026-10-27）：挑出**本次相对现状有改动**的任务键。
 *
 * 为什么需要：UI 保存时 PUT 的是**整张任务表**，而 N-72 的可用性校验作用于整个 body ⇒
 * 任何一条**历史遗留**的坏条目（模型已删 / 供应商未激活 …）都会阻断与它无关的修改。
 * 实测：`translation` / `quick` / `scheduled` / `embedding` 指向不可用供应商时，
 * 想改 `chat` 也会 400「任务分工未保存」。
 *
 * 口径：**改哪个键就校验哪个键**（既保住 N-72 的防线，也不让旧问题锁死保存）。
 */
export function pickChangedTaskAssignments(
  next: Record<string, unknown>,
  /** 现状（`modelRouter.getTasks()`；具名接口无索引签名 ⇒ 按 `object` 收，用 `Object.entries` 读） */
  current: object
): Record<string, unknown> {
  const currentMap = new Map(Object.entries(current));
  const changed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (currentMap.get(key) !== value) changed[key] = value;
  }
  return changed;
}

/**
 * N-72（2026-09-25）：校验任务分工里**每个非空**路由目标是否可用。
 *
 * 返回问题描述列表（空数组 ⇒ 通过）。**只读校验**：不改写入参、不自动改正、不静默回退。
 */
export async function validateTaskRoutingTargets(
  body: Record<string, unknown>,
  deps?: TaskRoutingValidationDeps
): Promise<string[]> {
  const problems: string[] = [];
  const entries = Object.entries(body).filter(
    ([, value]) => typeof value === 'string' && value.trim() !== ''
  );
  if (entries.length === 0) return problems;

  const resolved: TaskRoutingValidationDeps = deps ?? {
    getPricingById: (id) => modelPricingService.getPricingById(id),
    getPricing: (modelId) => modelPricingService.getPricing(modelId),
    listProviders: async () => {
      const { getProviderManager } =
        await import('../providers/ProviderManager.js');
      return getProviderManager().listProviders();
    },
  };

  const providers = await resolved.listProviders();

  for (const [taskType, value] of entries) {
    const target = String(value);
    // 按 DB id（UI 传 uuid）优先，兼容传 modelId 的调用方
    const record =
      (await resolved.getPricingById(target)) ??
      (await resolved.getPricing(target));

    if (!record) {
      problems.push(
        `「${taskType}」指向的模型 ${target} 不存在（可能已被删除）`
      );
      continue;
    }
    if (!record.enabled) {
      problems.push(
        `「${taskType}」指向的模型「${record.displayName}」已禁用（enabled=0）`
      );
      continue;
    }
    // `model_registry.provider_id` 有**两种形态**：`ai_providers.id`（UUID 强绑定）与
    // provider_type（如 deepseek / llamacpp 的松绑定）—— 两种都要认。
    // 只认后者时，强绑定的模型（如 Ollama 的 qwen3.6-27b:latest）会被误判「供应商未注册」，
    // 实测 2026-11-04：把 `local` 指向已激活的 Ollama 仍 400。
    // 口径与同文件 handleListModels / handleSwitchModel 的「UUID 优先，再兼容 provider_type」一致。
    const provider =
      providers.find((p) => p.id === record.providerId) ??
      providers.find((p) => p.providerType === record.providerId);
    if (!provider) {
      problems.push(
        `「${taskType}」的模型「${record.displayName}」其供应商「${record.providerId}」未注册`
      );
      continue;
    }
    if (!provider.isActive) {
      problems.push(
        `「${taskType}」的模型「${record.displayName}」其供应商「${provider.name}」未激活（is_active=0）`
      );
    }
  }
  return problems;
}

/**
 * 任务分工入参**形状**校验（I6，2026-11-08）：返回"值不是字符串"的键。
 *
 * 期望扁平映射 `{taskType: "<模型ID>"}`；把 `GET /v1/models/tasks` 的
 * `{tasks:{…}}` 包裹结构原样 PUT 回来是实测触发路径（对象进 SQLite 绑定参数 ⇒ 500）。
 * `null` / `undefined` 视为"清空该路由"，属合法值（与 N-72 校验口径一致）。
 */
export function findInvalidTaskAssignmentValues(
  body: Record<string, unknown>
): string[] {
  return Object.entries(body)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'string')
    .map(([k]) => k);
}

/**
 * PUT /v1/models/tasks — 保存任务分工配置
 */
export async function handleSaveTasks(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;

    // 2026-11-08（真机 I6）：**入参形状校验** —— 期望扁平映射 `{taskType: "<模型ID>"}`。
    // 实测把 `GET /v1/models/tasks` 的返回体（`{tasks:{...}}`）原样 PUT 回来时，
    // 对象被塞进 SQLite 绑定参数 ⇒ `Binding expected string...` ⇒ 落到 catch 变成
    // **500 且把内部 SQLite 错误回给客户端**（既不准确也泄露实现细节）。
    // 现口径：非字符串值（含嵌套对象）⇒ 400 + 指明正确形状。
    const invalidKeys = findInvalidTaskAssignmentValues(body);
    if (invalidKeys.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error:
            `任务分工格式错误：${invalidKeys.join('、')} 的值必须是字符串` +
            '（期望扁平映射 `{taskType: "<模型ID>"}`；不要原样回传 `GET /v1/models/tasks` 的 `{tasks:{…}}` 包裹结构）',
          invalidKeys,
        })
      );
      return;
    }

    // N-72（2026-09-25）：保存前**校验每个路由目标的可用性**。
    //
    // 背景（实测暴露）：任务分工里 `agent` / `local` 曾指向一个 `enabled=0` 的模型
    // （其 provider `llamacpp` 的 `is_active=0`）却被**成功存下**，直到子代理真正执行
    // 才报"子代理模型未解析到可用供应商"—— 报错发生在 agent 侧，用户难以定位"是路由配错了"。
    //
    // 口径：① **只校验非空值**（空串/null ⇒ 允许，清空路由是合法操作）；
    //      ② 目标须可解析到模型（按 DB id，兼容传 modelId）+ 模型 `enabled` +
    //         其 provider 已注册且 `isActive`；
    //      ③ 不通过 ⇒ **400 + 逐键列出原因**（不静默回退、不自动改写用户的选择）。
    const { modelRouter } = await import('../modelRouter.js');
    // P2-6（2026-10-27）：只校验**本次改动**的键 —— 全量 PUT 下，历史遗留的坏条目
    // 不应阻断无关修改（改哪个键就校验哪个键，N-72 的防线不变）。
    const changedAssignments = pickChangedTaskAssignments(
      body,
      modelRouter.getTasks()
    );
    const routingProblems =
      await validateTaskRoutingTargets(changedAssignments);
    if (routingProblems.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: `任务分工未保存：${routingProblems.join('；')}`,
          details: routingProblems,
        })
      );
      return;
    }

    await modelRouter.setTasks(body);
    // KB-TASK-FIX（2026-08-28）：任务分工变更后刷新运行时缓存——
    // 原实现只写 DB + _taskCache，resolveAsync 的 UUID 兜底走 ModelPricingService
    // 内存缓存（未刷新则查不到新 UUID → 返回空 → 调用方回退默认 provider，
    // 曾导致知识库编译回退到本地 llama.cpp 报 "Unable to connect"）。
    // 与 handleUpdateModel 的刷新逻辑保持一致。
    await modelRouter.invalidateUuidCache().catch((err: unknown) => {
      void handleError(err, {
        module: 'ai:modelManagement',
        action: 'saveTasks:invalidateUuidCache',
      });
    });
    const { ModelRegistry } = await import('../models/ModelRegistry.js');
    ModelRegistry.getInstance()
      .refreshDbPricing()
      .catch((err: unknown) => {
        void handleError(err, {
          module: 'ai:modelManagement',
          action: 'saveTasks:refreshDbPricing',
        });
      });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'updateTasks',
    });
    // 2026-11-08（I6）：**不回显内部错误文本** —— 原实现把 SQLite 绑定错误原样回给客户端
    // （`Binding expected string...`），既误导用户也泄露实现细节；细节留在服务端日志。
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '保存任务分工失败（内部错误，详见服务端日志）',
    });
  }
}

/**
 * S3: GET /v1/models/phase-mapping — 获取阶段→模型直配映射
 */
export async function handleGetPhaseMapping(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const { modelRouter } = await import('../modelRouter.js');
    const mapping = modelRouter.getPhaseMapping();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(mapping));
  } catch (err) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
      cause: err,
    });
  }
}

/**
 * 校验阶段映射保存入参：
 * 1. 形状校验（非字符串值直接拒绝，避免 SQLite 绑定对象导致 500）；
 * 2. 只校验**本次改动**阶段键的目标可用性（与任务分工 P2-6 口径一致）。
 */
export async function validatePhaseMappingSave(
  body: Record<string, unknown>,
  current: object,
  deps?: TaskRoutingValidationDeps
): Promise<{ shapeErrors: string[]; routingProblems: string[] }> {
  const shapeErrors = findInvalidTaskAssignmentValues(body);
  if (shapeErrors.length > 0) {
    return { shapeErrors, routingProblems: [] };
  }
  const changed = pickChangedTaskAssignments(body, current);
  const routingProblems = await validateTaskRoutingTargets(changed, deps);
  return { shapeErrors: [], routingProblems };
}

/**
 * S3: PUT /v1/models/phase-mapping — 保存阶段→模型直配映射
 */
export async function handleSavePhaseMapping(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const { modelRouter } = await import('../modelRouter.js');
    const { shapeErrors, routingProblems } = await validatePhaseMappingSave(
      body,
      modelRouter.getPhaseMapping()
    );
    if (shapeErrors.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error:
            `阶段偏好格式错误：${shapeErrors.join('、')} 的值必须是字符串` +
            '（期望扁平映射 `{phase: "<模型ID>"}`）',
          invalidKeys: shapeErrors,
        })
      );
      return;
    }
    if (routingProblems.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: `阶段偏好未保存：${routingProblems.join('；')}`,
          details: routingProblems,
        })
      );
      return;
    }
    await modelRouter.setPhaseMapping(
      body as unknown as Parameters<typeof modelRouter.setPhaseMapping>[0]
    );
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
      cause: err,
    });
  }
}

/**
 * GET /v1/models/tasks/validate — 校验任务分工（检查模型能力匹配）
 */
export async function handleValidateTasks(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const { modelRouter } = await import('../modelRouter.js');
    const issues = await modelRouter.validateTaskAssignment();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ valid: issues.length === 0, issues }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'validateTasks',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}

/** 默认 Provider 解析所需的注册表最小接口 */
export interface DefaultProviderRegistryLookup {
  has(id: string): boolean;
  getByType(providerType: string): AIProvider | undefined;
}

/**
 * 将前端传入的 providerId（可能是 DB UUID / 直接 id / providerType）
 * 解析为 ProviderRegistry 的注册 key。
 * DB 同步 Provider 的注册 key 为 `db:<uuid>`，不能把 raw UUID 直接传给 setDefaultProvider。
 */
export function resolveDefaultProviderRegistryId(
  providerId: string,
  registry: DefaultProviderRegistryLookup,
  getRegistryId?: (dbProviderId: string) => string | undefined
): string | undefined {
  const mapped = getRegistryId?.(providerId);
  if (mapped && registry.has(mapped)) return mapped;
  const dbKey = `db:${providerId}`;
  if (registry.has(dbKey)) return dbKey;
  if (registry.has(providerId)) return providerId;
  const byType = registry.getByType(providerId);
  if (byType && registry.has(byType.id)) return byType.id;
  return undefined;
}

/**
 * PUT /v1/models/default — 设置默认模型
 *
 * 同步更新 ProviderRegistry、CoreAPI 和 ModelRouter，
 * 确保状态栏轮询和任务路由均能感知到变更。
 */
export async function handleSetDefaultModel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const rawModelId = body.modelId;
    const modelId = typeof rawModelId === 'string' ? rawModelId.trim() : '';
    if (!modelId) {
      sendError(res, 'modelId 不能为空', 400);
      return;
    }
    const rawProviderId = body.providerId;
    if (rawProviderId !== undefined && typeof rawProviderId !== 'string') {
      sendError(res, 'providerId 必须为字符串', 400);
      return;
    }
    const providerId =
      typeof rawProviderId === 'string'
        ? rawProviderId.trim() || undefined
        : undefined;

    await modelPricingService.initialize();

    // modelId 可以是模型名（如 "deepseek-chat"）或 UUID
    let record = await modelPricingService.getPricing(modelId);
    if (!record) {
      record = await modelPricingService.getPricingById(modelId);
    }
    if (!record) {
      sendError(res, `模型 ${modelId} 不存在`, 404);
      return;
    }
    if (record.enabled === false) {
      sendError(
        res,
        `模型 ${record.displayName || record.modelId} 已禁用，无法设为默认模型`,
        400
      );
      return;
    }

    // 持久化到 DB 并更新 UUID 缓存（先持久化成功再更新运行态）
    const { modelRouter } = await import('../modelRouter.js');
    await modelRouter.setCurrentModel(record.id, record.modelId);

    // 设置 CoreAPI 当前模型名（状态栏轮询依赖）
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl.js');
    getCoreAPI().setModelName(record.modelId);

    // 设置默认 Provider（DB UUID → 注册 key db:<uuid> / 直接 id / 类型别名）
    // 模型已绑定供应商时以 DB 记录为准，缺失时才回退调用方传入值
    const effectiveProviderId = record.providerId || providerId;
    if (effectiveProviderId) {
      const { providerRegistry } =
        await import('../providers/ProviderRegistry.js');
      const { getRegistryId } =
        await import('../providers/ProviderSyncService.js');
      const registryId = resolveDefaultProviderRegistryId(
        effectiveProviderId,
        providerRegistry,
        getRegistryId
      );
      try {
        if (registryId) providerRegistry.setDefaultProvider(registryId);
      } catch {
        // provider 不在 Registry 中，跳过（不影响模型设置）
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true }));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'setDefaultModel',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: (err as Error).message,
    });
  }
}
