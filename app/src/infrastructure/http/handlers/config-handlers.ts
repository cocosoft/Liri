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
  const { readLandlockConfig } = await import('@modules/sandbox');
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
    const { value } = JSON.parse(body);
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
      const sandbox = await import('@modules/sandbox');
      sandbox.LandlockDetector.clearCache();
      sandbox.clearMacOSSandboxCapabilityCache();
      sandbox.clearWindowsSandboxCapabilityCache();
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

/**
 * 递归复制目录（带回滚令牌）
 * @param src 源目录
 * @param dest 目标目录
 * @param fs fs 模块
 * @param path path 模块
 * @returns 复制结果统计
 */
function copyDirectory(
  src: string,
  dest: string,
  fs: {
    existsSync(p: string): boolean;
    mkdirSync(p: string, opts?: { recursive?: boolean }): void;
    readdirSync(
      p: string,
      opts?: { withFileTypes?: boolean }
    ): Array<{ name: string; isDirectory(): boolean }>;
    copyFileSync(src: string, dest: string): void;
  },
  path: { join(...segments: string[]): string },
  /** SQLite 一致性复制（`VACUUM INTO`）；缺省 ⇒ 普通 `copyFileSync` */
  copyDbFile?: (src: string, dest: string) => void
): { copied: number; skipped: number; errors: string[] } {
  let copied = 0;
  let skipped = 0;
  const errors: string[] = [];

  if (!fs.existsSync(src)) {
    return { copied, skipped, errors };
  }

  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    // 跳过迁移标记文件本身，避免误复制
    if (entry.name === '.migrating' || entry.name === '.migration_committed') {
      continue;
    }
    // P1-8（2026-12-05）：WAL/SHM 不单独复制 —— 数据已由一致性快照覆盖，
    // 复制活动 WAL 反而会得到"两个不同时刻"的库。
    if (/\.(db-wal|db-shm|db-journal)$/i.test(entry.name)) {
      skipped++;
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    try {
      if (entry.isDirectory()) {
        const result = copyDirectory(srcPath, destPath, fs, path, copyDbFile);
        copied += result.copied;
        skipped += result.skipped;
        errors.push(...result.errors);
      } else {
        if (!fs.existsSync(destPath)) {
          if (copyDbFile && /\.db$/i.test(entry.name)) {
            copyDbFile(srcPath, destPath);
          } else {
            fs.copyFileSync(srcPath, destPath);
          }
          copied++;
        } else {
          skipped++;
        }
      }
    } catch (err) {
      errors.push(`复制 ${srcPath} 失败: ${(err as Error).message}`);
    }
  }

  return { copied, skipped, errors };
}

/**
 * 回滚数据迁移：删除目标目录中的已复制内容
 * @param destDir 目标目录（将被清理）
 * @param fs fs 模块
 * @param path path 模块
 * @param oldDir 原数据目录（保留不动）
 */
function rollbackMigration(
  destDir: string,
  fs: {
    existsSync(p: string): boolean;
    readdirSync(
      p: string,
      opts?: { withFileTypes?: boolean }
    ): Array<{ name: string; isDirectory(): boolean }>;
    rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
    unlinkSync(p: string): void;
  },
  path: { join(...segments: string[]): string },
  _oldDir: string
): void {
  try {
    // 清理目标目录中除 .migrating 令牌外的所有文件和子目录
    if (fs.existsSync(destDir)) {
      const entries = fs.readdirSync(destDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === '.migrating') continue;
        const entryPath = path.join(destDir, entry.name);
        try {
          if (entry.isDirectory()) {
            fs.rmSync(entryPath, { recursive: true, force: true });
          } else {
            fs.unlinkSync(entryPath);
          }
        } catch (cleanErr) {
          // KB-CONFIG-CLEAN（2026-08-29）：清理个别条目失败静默 → 磁盘残留不可知
          logger.warn('配置迁移清理单个条目失败', {
            entryPath,
            error:
              cleanErr instanceof Error ? cleanErr.message : String(cleanErr),
          });
        }
      }
    }
  } catch (rollbackErr) {
    // KB-CONFIG-ROLLBACK（2026-08-29）：回滚清理失败静默 → 数据残留原目录不可知
    logger.warn('配置迁移回滚清理失败（数据保留在原目录）', {
      error:
        rollbackErr instanceof Error
          ? rollbackErr.message
          : String(rollbackErr),
    });
  }
}

/**
 * 设置用户数据目录 PUT /v1/settings/data-directory
 * 使用两阶段迁移：全部复制成功后才切换目录，复制失败则回滚清理
 * @param req
 * @param res
 * @param options.migrate 是否迁移现有数据（默认 true）
 */
export async function handleSetDataDirectory(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const payload = JSON.parse(body);
    const {
      directory,
      migrate = true,
      cleanupOldDirectory = false,
      cleanupMode = 'deferred',
    } = payload;

    if (typeof cleanupOldDirectory !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'cleanupOldDirectory 必须是布尔值',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }
    if (cleanupMode !== 'deferred' && cleanupMode !== 'immediate') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: "cleanupMode 只能是 'deferred' 或 'immediate'",
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    if (!directory || typeof directory !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: '目录路径不能为空',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    const fs = await import('fs');
    const path = await import('path');
    const {
      resolvePyappHome,
      setUserDataDirOverride,
      getUserDataDirOverride,
      isPathWithin,
    } = await import('@openliri/infra/environment');
    const resolvedDir = path.resolve(directory);

    // P2-11（2026-12-05）：`LIRI_DATA_DIR` 优先级高于设置 ⇒ 存在时禁止"看起来生效"的保存
    const envDataDir = process.env['LIRI_DATA_DIR']?.trim();
    if (envDataDir) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `当前由环境变量 LIRI_DATA_DIR（${envDataDir}）接管数据目录，请移除该变量后再从设置中修改`,
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    const currentDir = resolvePyappHome();
    // P2-10（2026-12-05）：拒绝源/目标互相包含（含相等）—— 否则递归复制会把目标自己列进去
    const sameDir =
      isPathWithin(currentDir, resolvedDir) &&
      isPathWithin(resolvedDir, currentDir);
    if (
      !sameDir &&
      (isPathWithin(currentDir, resolvedDir) ||
        isPathWithin(resolvedDir, currentDir))
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              '目标目录不能位于当前数据目录内，也不能包含当前数据目录（请选择其他目录）',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    // 验证目录可写（同路径 ⇒ 无需创建/探测）
    if (!sameDir) {
      try {
        if (!fs.existsSync(resolvedDir)) {
          fs.mkdirSync(resolvedDir, { recursive: true });
        }
        const testFile = path.join(resolvedDir, '.write_test');
        fs.writeFileSync(testFile, '');
        fs.unlinkSync(testFile);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `无法创建或写入目录: ${(err as Error).message}`,
              type: 'invalid_request_error',
            },
          })
        );
        return;
      }
    }

    // 执行数据迁移（两阶段：先复制，成功后再切换）
    let migrationResult: {
      copied: number;
      skipped: number;
      errors: string[];
      cleaned?: number;
      cleanedErrors?: string[];
    } | null = null;
    if (migrate && !sameDir && fs.existsSync(currentDir)) {
      // 阶段一：写迁移令牌，标记迁移进行中
      try {
        fs.writeFileSync(
          path.join(resolvedDir, '.migrating'),
          Date.now().toString(),
          'utf-8'
        );
      } catch (tokenErr) {
        // KB-CONFIG-TOKEN（2026-08-29）：迁移令牌写入失败静默 → 迁移中断后无法识别残留
        logger.warn('迁移令牌写入失败', {
          resolvedDir,
          error:
            tokenErr instanceof Error ? tokenErr.message : String(tokenErr),
        });
      }

      // P1-8（2026-12-05）：SQLite 用 `VACUUM INTO` 生成**一致性快照**，
      // 不再直接复制活动 WAL/SHM（两者可能来自不同时刻）。
      const { openBunDatabase } = await import('@openliri/infra/external');
      const copyDbFile = (src: string, dest: string): void => {
        const destParent = path.dirname(dest);
        if (!fs.existsSync(destParent)) {
          fs.mkdirSync(destParent, { recursive: true });
        }
        if (fs.existsSync(dest)) fs.unlinkSync(dest);
        const db = openBunDatabase(src, { readonly: true });
        try {
          // 路径转义后内联（VACUUM INTO 的目标是表达式，不同驱动对占位符支持不一）
          db.run(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
        } finally {
          db.close();
        }
      };
      migrationResult = copyDirectory(
        currentDir,
        resolvedDir,
        fs,
        path,
        copyDbFile
      );

      // 检查迁移是否出错，出错则执行回滚
      if (migrationResult.errors.length > 0) {
        rollbackMigration(resolvedDir, fs, path, currentDir);

        // 2026-12-12（P2 收尾）：5xx 走唯一构造点；业务位（原顶层 message / directory /
        // migration / rolledBack）移入 details（键名不变）。客户端读 `error.message`
        // 展示失败原因，成功路径才读 `migration`（错误路径从不读这几个字段）。
        sendApiError(res, {
          status: 500,
          code: 'migration_error',
          message: `迁移过程中出现 ${migrationResult.errors.length} 个错误，目录已回滚`,
          details: {
            message: `数据迁移失败，已回滚，保留了 ${migrationResult.copied} 个已复制的文件作为备份参考`,
            directory: resolvedDir,
            migration: migrationResult,
            rolledBack: true,
          },
        });
        return;
      }

      // 阶段二：写迁移完成标记
      try {
        fs.writeFileSync(
          path.join(resolvedDir, '.migration_committed'),
          Date.now().toString(),
          'utf-8'
        );
      } catch (commitErr) {
        // KB-CONFIG-COMMIT（2026-08-29）：完成标记写入失败静默 → 下次迁移可能重复执行
        logger.warn('迁移完成标记写入失败', {
          resolvedDir,
          error:
            commitErr instanceof Error ? commitErr.message : String(commitErr),
        });
      }
    }

    // 设置全局覆盖（当前进程 + 下次启动）
    if (!sameDir) setUserDataDirOverride(resolvedDir);

    // 持久化：ConfigManager（新） + settings.json（向后兼容）
    const { configManager, updateUserSettings } =
      await import('@openliri/infra/config');
    configManager.setConfigValue('system.dataDirectory', resolvedDir);
    // P1-7（2026-12-05）：settings.json 必须写在**启动时读取的位置**（默认 home）。
    // 若带着 override 写，文件会落到新目录 ⇒ 下次启动仍读旧文件，配置"保存了但没生效"。
    const previousOverride = getUserDataDirOverride();
    setUserDataDirOverride(null);
    try {
      updateUserSettings({ dataDirectory: resolvedDir });
    } finally {
      setUserDataDirOverride(previousOverride);
    }

    // P3（2026-12-05）：旧目录清理。默认延后到下次启动（当前进程仍持有旧目录
    // DB/日志句柄）；用户显式选 immediate 时立即尝试，失败自动回退为下次启动重试。
    let cleanupScheduled = false;
    let cleanupError: string | undefined;
    let cleaned: number | undefined;
    let cleanedErrors: string[] | undefined;
    if (
      cleanupOldDirectory &&
      !sameDir &&
      migrationResult &&
      migrationResult.errors.length === 0
    ) {
      const { scheduleOldDataDirCleanup, cleanupOldDataDirNow } =
        await import('@openliri/infra/environment/pendingCleanup');
      if (cleanupMode === 'immediate') {
        const now = cleanupOldDataDirNow(currentDir);
        cleaned = now.removed;
        if (now.errors.length > 0) {
          cleanedErrors = now.errors.slice(0, 10);
          // 运行中文件占用等失败 ⇒ 保留延迟清理，下次启动重试
          const scheduled = scheduleOldDataDirCleanup(currentDir);
          cleanupScheduled = scheduled.ok;
          if (!scheduled.ok) cleanupError = scheduled.error;
        }
      } else {
        const scheduled = scheduleOldDataDirCleanup(currentDir);
        cleanupScheduled = scheduled.ok;
        if (!scheduled.ok) cleanupError = scheduled.error;
      }
      if (migrationResult) {
        if (cleaned !== undefined) migrationResult.cleaned = cleaned;
        if (cleanedErrors) migrationResult.cleanedErrors = cleanedErrors;
      }
    }

    let message = sameDir
      ? '数据目录未变化'
      : migrationResult
        ? `数据目录已更新并完成迁移（${migrationResult.copied} 个文件）；请**重启应用**后生效`
        : '数据目录已更新；请**重启应用**后生效';
    if (cleaned !== undefined) message += `；已立即清理旧目录 ${cleaned} 项`;
    if (cleanupScheduled) message += '；旧目录将在下次启动继续清理';

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        message,
        directory: resolvedDir,
        // P1-7：运行中的 DB / 日志 / 缓存仍指向旧目录 ⇒ 必须重启才能完全切换
        requiresRestart: !sameDir,
        migration: migrationResult,
        // P3：cleanupScheduled = 已登记下次启动清理（deferred 或 immediate 失败回退）
        cleanupScheduled,
        cleanupMode,
        ...(cleanupError ? { cleanupError } : {}),
      })
    );
  } catch (error) {
    ctx.sendError(res, error);
  }
}

// ========== 项目存放位置（P2，2026-11-03）==========
//
// 与"数据目录"刻意分开：数据目录是配置/会话库/附件；项目存放位置是用户可见的
// 代码/产物目录（`<root>/<projectId>`）。语义与优先级见
// `packages/infra/src/environment/paths.ts#resolveDefaultProjectWorkspaceRoot`。

/** GET /v1/settings/projects-directory — 项目存放位置信息（生效值 / 已配置 / 默认 / env 覆盖） */
export async function handleGetProjectsDirectory(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const {
      resolveDefaultProjectWorkspaceRoot,
      getProjectWorkspaceEnvOverride,
    } = await import('@openliri/infra/environment');
    const { loadUserSettings, PROJECTS_DIRECTORY_SETTING_KEY } =
      await import('@openliri/infra/config');

    const configured = loadUserSettings()[PROJECTS_DIRECTORY_SETTING_KEY];
    const configuredDirectory =
      typeof configured === 'string' && configured.trim()
        ? configured.trim()
        : null;
    // 空 env ⇒ 纯默认值（忽略 LIRI_PROJECTS_DIR 覆盖），供页面显示"默认目录"
    const defaultDirectory = resolveDefaultProjectWorkspaceRoot({}, {});

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        currentDirectory:
          getProjectWorkspaceEnvOverride() ??
          configuredDirectory ??
          defaultDirectory,
        configuredDirectory,
        defaultDirectory,
        envProjectsDir: getProjectWorkspaceEnvOverride(),
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'http:config',
      action: 'get_projects_directory',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(error),
    });
  }
}

/**
 * PUT /v1/settings/projects-directory — 保存项目存放位置。
 *
 * - `directory` 为空 / 缺省 ⇒ **恢复默认**（删除设置键，不删文件）；
 * - 否则必须可解析为绝对路径；已存在必须是目录；不存在则创建（并做一次写探针）；
 * - **只影响此后新建的项目**：存量 `project.json#sandboxPath` 是绝对路径，不会被改写
 *  （迁移用户已有项目是另一个动作，未在本接口里做）。
 */
export async function handleSetProjectsDirectory(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const payload = JSON.parse(body || '{}') as { directory?: unknown };
    const raw = payload?.directory;

    const {
      updateUserSettings,
      deleteUserSetting,
      PROJECTS_DIRECTORY_SETTING_KEY,
    } = await import('@openliri/infra/config');
    const { resolveDefaultProjectWorkspaceRoot } =
      await import('@openliri/infra/environment');
    const fs = await import('fs');
    const path = await import('path');

    const reset =
      raw === undefined ||
      raw === null ||
      (typeof raw === 'string' && raw.trim().length === 0);
    if (reset) {
      deleteUserSetting(PROJECTS_DIRECTORY_SETTING_KEY);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          configuredDirectory: null,
          currentDirectory: resolveDefaultProjectWorkspaceRoot({}, {}),
          message: '已恢复默认项目存放位置',
        })
      );
      return;
    }

    if (typeof raw !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: '目录路径必须为字符串',
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    const resolvedDir = path.resolve(raw.trim());
    if (fs.existsSync(resolvedDir) && !fs.statSync(resolvedDir).isDirectory()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `路径已存在但不是目录: ${resolvedDir}（请换一个路径或先移走该文件）`,
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    try {
      if (!fs.existsSync(resolvedDir)) {
        fs.mkdirSync(resolvedDir, { recursive: true });
      }
      const probe = path.join(resolvedDir, '.liri_write_test');
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `无法创建或写入目录: ${(err as Error).message}`,
            type: 'invalid_request_error',
          },
        })
      );
      return;
    }

    updateUserSettings({ [PROJECTS_DIRECTORY_SETTING_KEY]: resolvedDir });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        configuredDirectory: resolvedDir,
        currentDirectory: resolvedDir,
        message: '项目存放位置已更新（仅影响此后新建的项目）',
      })
    );
  } catch (error) {
    ctx.sendError(res, error);
  }
}
