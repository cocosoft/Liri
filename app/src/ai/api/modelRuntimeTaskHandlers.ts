/**
 * ModelRuntime 任务路由 / 阶段映射 / 默认模型处理器（P2 切片 12 / issue #1492 自 ModelRuntimeAPI.ts 抽出）
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { modelPricingService } from '../models/ModelPricingService.js';
import type { AIProvider } from '../providers/AIProvider.js';
import { parseBody, sendError } from './utils.js';
import { sendApiError } from '@modules/infrastructure';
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
    const rawBody = (await parseBody(req)) as Record<string, unknown>;
    // #556：兼容顶层 fallbacks 映射（与扁平 tasks 同时提交），其余旧形状保持兼容
    const fallbacksInput =
      rawBody.fallbacks &&
      typeof rawBody.fallbacks === 'object' &&
      !Array.isArray(rawBody.fallbacks)
        ? (rawBody.fallbacks as Record<string, unknown>)
        : undefined;
    const body: Record<string, unknown> = { ...rawBody };
    delete body.fallbacks;
    if (fallbacksInput) {
      const invalidFallbacks = Object.entries(fallbacksInput)
        .filter(
          ([, v]) => v !== null && v !== undefined && typeof v !== 'string'
        )
        .map(([k]) => k);
      if (invalidFallbacks.length > 0) {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(
          JSON.stringify({
            error: `备用模型格式错误：${invalidFallbacks.join('、')} 的值必须是字符串`,
            invalidKeys: invalidFallbacks,
          })
        );
        return;
      }
    }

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
    const fallbackProblems = fallbacksInput
      ? await validateTaskRoutingTargets(
          Object.fromEntries(
            Object.entries(fallbacksInput).filter(
              ([, v]) => typeof v === 'string' && v.trim() !== ''
            )
          )
        )
      : [];
    const routingProblems = [
      ...(await validateTaskRoutingTargets(changedAssignments)),
      ...fallbackProblems.map((p) => `备用 ${p}`),
    ];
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

    await modelRouter.setTasks(
      body as Record<string, string>,
      fallbacksInput as Record<string, string | null | undefined> | undefined
    );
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
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'getPhaseMapping',
    });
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
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'savePhaseMapping',
    });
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
        /* @ignore-catch — provider 不在 Registry 中，跳过（不影响模型设置） */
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
