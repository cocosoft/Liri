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

import type http from 'http';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { broadcastEvent } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { refreshCheckpointLogConfig } from '@openliri/infra/config';
// 2026-11-03：配置写入后通知**进程内**订阅方（此前只有 SSE 的 `config:updated`，
// 后端自己的运行时（如 AlwaysOn）收不到 ⇒ `features.alwaysOn` 是死开关）。
import { globalEventBus } from '@openliri/kernel';
// R1（2026-11-17）：工具规则不得经通用配置段写入（唯一入口 /v1/permissions/rules）
import { findToolRuleField } from './config-permission-guard';
// S3（2026-11-17）：沙箱 landlock 四项的写入校验（绝对路径 / 根目录 / app home 保护）
import { applyLandlockConfigPatch } from './sandbox-config-guard';
import { validateRouterConfigPatch } from './router-config-validation';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

const logger = getLogger('http:config');

// ========== Config Handlers ==========

/** 按顶层 key 或点号嵌套路径从（已脱敏）配置对象读取值 */
function readConfigValueByKey(
  config: Record<string, unknown>,
  key: string
): unknown {
  if (key in config) return config[key];
  let current: unknown = config;
  for (const segment of key.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current)
    ) {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (!(segment in record)) return undefined;
    current = record[segment];
  }
  return current;
}

export async function handleListConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { configManager } = await import('@openliri/infra/config');
    const globalConfig = configManager.getRedactedGlobalConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(globalConfig || {}));
  } catch {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  }
}

/**
 * 处理获取指定配置项请求
 */
export async function handleGetConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  key: string
): Promise<void> {
  try {
    const { configManager } = await import('@openliri/infra/config');
    const redacted =
      configManager.getRedactedGlobalConfig() as unknown as Record<
        string,
        unknown
      >;
    const value = readConfigValueByKey(redacted, key);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key, value }));
  } catch {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key, value: null }));
  }
}

/**
 * S3：`sandbox` 段允许经本接口写入的顶层字段。
 *
 * `enabled` / `permissionLevel` 有专门入口 `PUT /v1/sandbox/config`（含运行时同步），
 * 这里一律拒绝 —— 同一份数据两条写路径会重演 R1 要防的"改 A 生效 B"。
 */
const SANDBOX_ALLOWED_TOP_FIELDS = new Set(['landlock', 'forceWithReason']);

type PreparedSandboxWrite =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; field: string; message: string };

/**
 * 把 `{ landlock, forceWithReason? }` 补丁校验并合并进当前 `sandbox` 段。
 *
 * 只做 landlock；合并保留 `sandbox.enabled` / `permissionLevel` 等既有字段
 * （`setConfigValue('sandbox', …)` 是**整段替换** ⇒ 不合并会把它们整块抹掉）。
 * 校验内核已抽成纯函数（`applyLandlockConfigPatch`），本函数只做 IO 与审计。
 */
async function prepareSandboxLandlockWrite(
  rawValue: unknown
): Promise<PreparedSandboxWrite> {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return { ok: false, field: 'sandbox', message: 'sandbox 配置必须是对象' };
  }
  const record = rawValue as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!SANDBOX_ALLOWED_TOP_FIELDS.has(field)) {
      return {
        ok: false,
        field: `sandbox.${field}`,
        message: `sandbox.${field} 不由此接口写入（enabled / permissionLevel 请用 PUT /v1/sandbox/config）`,
      };
    }
  }
  if (!('landlock' in record)) {
    return {
      ok: false,
      field: 'sandbox.landlock',
      message: '缺少 sandbox.landlock',
    };
  }

  const { configManager } = await import('@openliri/infra/config');
  const { readLandlockConfig } = await getCoreAPI().getSandboxOps();
  const { resolvePyappHome } = await import('@openliri/infra/environment');

  const before = readLandlockConfig();
  const result = applyLandlockConfigPatch({
    current: before,
    patch: record.landlock,
    appHome: resolvePyappHome(),
    forceWithReason: record.forceWithReason,
  });
  if (!result.ok) return result;

  const changed =
    before.enabled !== result.next.enabled ||
    before.bashEnabled !== result.next.bashEnabled ||
    before.failClosed !== result.next.failClosed ||
    JSON.stringify(before.bashExtraWritablePaths) !==
      JSON.stringify(result.next.bashExtraWritablePaths);
  if (changed || result.forcedPaths.length > 0) {
    // 审计口径与工具规则写入口一致：结构化日志事件（`permission:rule_*` 同款），
    // 含 before/after；`forcedPaths` 非空 = 用户显式放弃 `~/.pyapp` 保护（见方案 §11.5）。
    logger.info('settings:sandbox:changed', {
      before,
      after: result.next,
      forcedPaths: result.forcedPaths,
      changed,
    });
  }

  const currentSegment =
    configManager.getConfigValue<Record<string, unknown>>('sandbox') ?? {};
  return { ok: true, value: { ...currentSegment, landlock: result.next } };
}

/** 应用时区变更后迁移现有 cron/rrule 任务并唤醒调度器 */
async function migrateCronTasksToApplicationTimezone(): Promise<void> {
  const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
  const { wakeGlobalCronScheduler } =
    await import('@openliri/tasks/cron/GlobalCronScheduler');
  const taskOps = await getCoreAPI().getTaskOpsPort();
  const service = await taskOps.createCronService();
  try {
    const migrated = await service.migrateTimezone?.();
    if (migrated && migrated > 0) {
      wakeGlobalCronScheduler();
      logger.info('Cron 任务时区已随应用设置迁移', { migrated });
    }
  } finally {
    await service.close();
  }
}

/**
 * 处理设置配置项请求
 */
export async function handleSetConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  key: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }
    // #2145：JSON body 必须为普通对象，null/数组/基础类型返回 400
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'JSON body must be an object' } })
      );
      return;
    }
    const { value } = parsed as { value?: unknown };
    // R1（2026-11-17）：`permission` 段只承载 B 体系命令规则 / 信任配置；
    // 工具规则（A 体系）唯一写入口是 `/v1/permissions/rules` ⇒ 混写直接拒绝（不静默落库）。
    if (key === 'permission') {
      const hit = findToolRuleField(value);
      if (hit) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `permission 配置段不接受工具规则字段「${hit.field}」（位置：${hit.path}）；工具规则请使用 /v1/permissions/rules`,
              field: hit.field,
              path: hit.path,
              writeEntry: '/v1/permissions/rules',
            },
          })
        );
        return;
      }
    }
    // S3（2026-11-17）：沙箱 landlock 四项经本段写入（设置方案 §11.2 / §11.5）。
    let writeValue: unknown = value;
    if (key === 'sandbox') {
      const prepared = await prepareSandboxLandlockWrite(value);
      if (!prepared.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: prepared.message,
              field: prepared.field,
              writeEntry: '/v1/config/sandbox',
            },
          })
        );
        return;
      }
      writeValue = prepared.value;
    }
    const { configManager } = await import('@openliri/infra/config');
    configManager.setConfigValue(key, writeValue);
    if (key === 'timezone') {
      void migrateCronTasksToApplicationTimezone().catch((err: unknown) =>
        handleError(err, {
          module: 'http:config',
          action: 'migrateCronTimezone',
        })
      );
    }
    // P2（08-09）：检查点日志开关变更时刷新缓存
    if (key === 'checkpointLog') {
      refreshCheckpointLogConfig();
    }
    if (key === 'sandbox') {
      // 评审 P1-2：三平台探测器都有模块级缓存（Windows 的**无失效条件**）⇒ 写完必须清，
      // 否则 bash 执行路径与 `GET /v1/diagnostics/sandbox/probe` 会继续回显旧结论。
      const sandbox = await getCoreAPI().getSandboxOps();
      sandbox.clearDetectorCaches();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, key, value: writeValue }));
    broadcastEvent('config:updated', { key, value: writeValue });
    // 进程内广播（后端运行时按用户设置即时生效；与上面 SSE 广播互不替代）
    globalEventBus.publish('config:changed', { key, value: writeValue });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:config-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

export async function handleDeleteConfig(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  key: string
): Promise<void> {
  try {
    const { configManager } = await import('@openliri/infra/config');
    // ConfigManager 没有 deleteConfigValue，通过 saveGlobalConfig 移除 key
    const { getConfig } = await import('@openliri/infra/config');
    const current = { ...(getConfig() as Record<string, unknown>) };
    delete current[key];
    configManager.setConfigValue(key, undefined as unknown);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, key }));
    broadcastEvent('config:deleted', { key });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:config-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

// ========== Router（智能路由）==========

/**
 * 获取 SmartRouter 当前配置与最近一次路由决策
 */
export async function handleRouterGetConfig(
  ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    const core = getCoreAPI();
    const router = core.getSmartRouter();

    const config = router?.getConfig() || null;
    const lastDecision = core.getLastRouteDecision();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: {
          enabled: config?.enabled ?? false,
          config,
          lastDecision,
          active: router !== null,
        },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:config-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

/**
 * 更新 SmartRouter 配置（运行时动态切换 + 持久化到 GlobalConfig）
 */
export async function handleRouterUpdateConfig(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_json',
        message: '请求体不是合法 JSON',
      });
      return;
    }
    const configValue =
      parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)
        ? (parsedBody as Record<string, unknown>).config
        : undefined;
    const validation = validateRouterConfigPatch(configValue);
    if (!validation.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_config',
        message: validation.message,
      });
      return;
    }
    const config = validation.config;

    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    const core = getCoreAPI();
    const router = core.getSmartRouter();

    if (!router) {
      sendApiError(res, {
        status: 404,
        code: 'not_initialized',
        message: 'SmartRouter 未初始化',
      });
      return;
    }

    // 更新运行时
    router.updateConfig(config);
    const mergedConfig = router.getConfig();

    // 持久化到 GlobalConfig.models.router（写入合并后的完整配置，与运行时一致）
    const { configManager } = await import('@openliri/infra/config');
    configManager.saveGlobalConfig((globalCfg) => ({
      ...globalCfg,
      models: {
        ...globalCfg.models,
        router: {
          ...globalCfg.models?.router,
          ...mergedConfig,
        } as NonNullable<NonNullable<typeof globalCfg.models>['router']>,
      },
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    broadcastEvent('router:updated', { config: mergedConfig });
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'handler_error' });
    if (!res.headersSent) {
      try {
        sendApiError(res, {
          status: 500,
          code: 'internal_error',
          message: 'Internal server error',
        });
      } catch (err) {
        handleError(err, {
          module: 'infrastructure:http:handlers:config-handlers',
          action: 'responseAlreadyEnded',
        });
      } /* res可能已结束, 忽略 */
    }
  }
}

// ========== 统一设置端点（从 LocalHTTPService.ts 迁移）==========

/**
 * 获取命名空间设置
 * GET /v1/settings/{namespace}
 */
export async function handleGetSettings(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  namespace: string
): Promise<void> {
  try {
    const { configManager } = await import('@openliri/infra/config');
    const settingsKey = `settings.${namespace}`;
    const value = configManager.getConfigValue(settingsKey);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ namespace, value: value ?? {} }));
  } catch {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ namespace, value: {} }));
  }
}

/**
 * 设置命名空间配置
 * PUT /v1/settings/{namespace}
 */
export async function handleSetSettings(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  namespace: string
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const values = JSON.parse(body || '{}');
    const { configManager } = await import('@openliri/infra/config');
    const settingsKey = `settings.${namespace}`;
    configManager.setConfigValue(settingsKey, values);
    if (
      namespace === 'voice' &&
      values &&
      typeof values === 'object' &&
      !Array.isArray(values)
    ) {
      const config = (values as Record<string, unknown>).config;
      if (config && typeof config === 'object' && !Array.isArray(config)) {
        const voiceConfig = config as {
          inputLanguage?: unknown;
          outputLanguage?: unknown;
          sttProviderId?: unknown;
        };
        const language =
          typeof voiceConfig.inputLanguage === 'string' &&
          voiceConfig.inputLanguage
            ? voiceConfig.inputLanguage
            : typeof voiceConfig.outputLanguage === 'string' &&
                voiceConfig.outputLanguage
              ? voiceConfig.outputLanguage
              : undefined;
        const sttProvider =
          typeof voiceConfig.sttProviderId === 'string' &&
          voiceConfig.sttProviderId
            ? voiceConfig.sttProviderId
            : undefined;
        const voiceModule = await import('@openliri/service/services/voice');
        voiceModule.default.updateConfig({ language, sttProvider });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, namespace, value: values }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

// ========== favicon / 数据目录设置（从 LocalHTTPService.ts 迁移）==========

/**
 * 处理 favicon 请求 — 返回 204 避免 404 控制台噪声
 */
export function handleFavicon(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): void {
  res.writeHead(204);
  res.end();
}

export {
  handleSetDataDirectory,
  handleGetProjectsDirectory,
  handleSetProjectsDirectory,
} from './config-directory-handlers';
