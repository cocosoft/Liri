/**
 * system-routes.ts — dispatchSystemRoutes
 *
 * 系统领域路由（2026-08-14 新增：休眠检测用户决策 API）
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import { readBody, json } from '../handler-utils';
import { sleepMonitor } from '@openliri/kernel';
import { APP_VERSION } from '@openliri/infra/constants';
import { resolveDataDir, resolvePyappHome } from '@openliri/infra/environment';
import {
  engageEstop,
  disengageEstop,
  isEstopEngaged,
  getEstopState,
} from '@openliri/infra/runtimeHost';
import {
  hasShutdownRequester,
  requestGracefulShutdown,
} from '../../shutdownRequest';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  handleDirectoryPickerList,
  handleDirectoryPickerMkdir,
} from '../directory-picker-handlers';

/**
 * dispatchSystemRoutes — 系统领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchSystemRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';

  // 应用信息（版本 / 数据目录 / 用户目录）
  if (method === 'GET' && url === '/v1/app/info') {
    await handleAppInfo(req, res);
    return true;
  }

  // Phase 4.3：应用内目录选择器（浏览器/远程环境兜底）
  if (method === 'GET' && url.startsWith('/v1/directory-picker/list')) {
    await handleDirectoryPickerList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/directory-picker/mkdir') {
    await handleDirectoryPickerMkdir(req, res);
    return true;
  }

  // 休眠检测：用户决策是否继续执行积压的定时任务
  if (method === 'POST' && url === '/v1/system/sleep/resolve') {
    await handleSleepResolve(req, res);
    return true;
  }

  // P3-4（2026-09-02）：全局急停（ESTOP）——状态查询 / 启用 / 解除
  if (method === 'GET' && url === '/v1/system/estop') {
    await handleGetEstop(res);
    return true;
  }
  if (method === 'POST' && url === '/v1/system/estop') {
    await handleEngageEstop(req, res, broadcastEvent);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/system/estop') {
    await handleDisengageEstop(res, broadcastEvent);
    return true;
  }

  // 2026-11-12：优雅关闭入口（Windows 上结束进程不投递信号 ⇒ 提供 HTTP 触发）
  if (method === 'POST' && url === '/v1/system/shutdown') {
    await handleShutdownRequest(res);
    return true;
  }

  // T3（2026-12-14）：诊断包 —— 最小信息导出（只读本地、不上传、断网可用）
  if (method === 'GET' && url === '/v1/diagnostics') {
    await handleCollectDiagnostics(res);
    return true;
  }
  if (method === 'POST' && url === '/v1/diagnostics/export') {
    await handleExportDiagnostics(res);
    return true;
  }

  return false;
}

/**
 * GET /v1/diagnostics — 返回 9 字段诊断 JSON（与 `liri diagnostics` 同源）
 */
async function handleCollectDiagnostics(
  res: http.ServerResponse
): Promise<void> {
  try {
    const { collectDiagnostics } =
      await import('@modules/runtime/diagnostics.js');
    json(res, 200, await collectDiagnostics());
  } catch (err) {
    void handleError(err, {
      module: 'app:http:system-routes',
      action: 'collectDiagnostics',
    });
    json(res, 500, {
      error: {
        message: `收集诊断信息失败: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
}

/**
 * POST /v1/diagnostics/export — 导出诊断 zip，返回本地绝对路径（不自动上传）
 */
async function handleExportDiagnostics(
  res: http.ServerResponse
): Promise<void> {
  try {
    const { exportDiagnosticsZip } =
      await import('@modules/runtime/diagnostics.js');
    const path = await exportDiagnosticsZip();
    json(res, 200, { path });
  } catch (err) {
    void handleError(err, {
      module: 'app:http:system-routes',
      action: 'exportDiagnostics',
    });
    json(res, 500, {
      error: {
        message: `导出诊断包失败: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
}

/**
 * POST /v1/system/shutdown — 触发优雅关闭（flush 事件缓冲 + 写 cleanShutdown 标记后退出）
 *
 * 两段式：先 `202 Accepted` 再触发关闭链 —— 关闭链第一步就是 `forceCloseSync()`
 * （立即释放端口），顺序颠倒会让调用方收到连接重置而非"已受理"。
 * 宿主未注册关闭链（单测 / 非入口模式）⇒ `503`，不得假装已受理。
 */
export async function handleShutdownRequest(
  res: http.ServerResponse
): Promise<void> {
  if (!hasShutdownRequester()) {
    json(res, 503, {
      error: { message: 'graceful shutdown is not wired in this host' },
    });
    return;
  }
  json(res, 202, { status: 'shutting_down' });
  // 延后一拍：确保响应已写出（关闭链会同步强关 HTTP 连接）
  setImmediate(() => {
    requestGracefulShutdown();
  });
}

/**
 * GET /v1/app/info — 应用信息（版本号来自 app/package.json，数出同源）
 */
async function handleAppInfo(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const modules = await getCoreAPI().getModuleEnablementSnapshot();
  let extensions: unknown[] = [];
  try {
    const snapshot = await getCoreAPI().getWorkbenchExtensionsSnapshot();
    if (Array.isArray(snapshot)) extensions = snapshot;
  } catch {
    // @ignore-catch — 扩展快照不可用不阻断 /v1/app/info 基础字段
  }
  let runtime:
    | {
        pid: number;
        startedAt: string;
        startedAtMs: number;
        appVersion: string;
        buildCommit: string;
        drift: unknown;
      }
    | undefined;
  try {
    // #2661：运行中版本/构建身份 + 与磁盘版本的漂移（供关于页/横幅提示需重启生效）
    const probe =
      await import('@openliri/infra/runtimeHost/RuntimeHealthProbe');
    const snap = probe.getRuntimeHealthSnapshot();
    runtime = {
      pid: snap.pid,
      startedAt: snap.startedAt,
      startedAtMs: snap.startedAtMs,
      appVersion: snap.appVersion,
      buildCommit: snap.buildCommit,
      drift: probe.inspectRuntimeVersionDrift(),
    };
  } catch {
    // @ignore-catch —— 运行信息不可用不阻断 /v1/app/info 基础字段
  }
  json(res, 200, {
    version: APP_VERSION,
    dataDir: resolveDataDir(),
    pyappHome: resolvePyappHome(),
    modules,
    extensions,
    ...(runtime ? { runtime } : {}),
  });
}

/**
 * POST /v1/system/sleep/resolve — 用户对休眠恢复的决策
 * body: { runMissed: boolean } — true 补跑积压任务；false 跳过积压任务
 */
async function handleSleepResolve(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    const body = raw ? (JSON.parse(raw) as { runMissed?: boolean }) : {};
    const runMissed = body?.runMissed === true;
    sleepMonitor.resolve(runMissed);
    json(res, 200, { ok: true, runMissed });
  } catch (err) {
    json(res, 400, {
      error: {
        message: `无效的请求体: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
}

/**
 * GET /v1/system/estop — 全局急停状态
 * 响应: { engaged: boolean, state: { reason?, engagedAt? } | null }
 */
async function handleGetEstop(res: http.ServerResponse): Promise<void> {
  json(res, 200, { engaged: isEstopEngaged(), state: getEstopState() });
}

/** ESTOP 状态变更 SSE 事件名（前端 useNotificationSSE 订阅） */
export const ESTOP_SSE_EVENT = 'system:estop_changed';

/**
 * POST /v1/system/estop — 启用全局急停（暂停新工作，不杀进行中的）
 * body: { reason?: string }
 */
async function handleEngageEstop(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  broadcastEvent: (event: string, data: unknown) => void
): Promise<void> {
  try {
    const raw = await readBody(req);
    const body = raw ? (JSON.parse(raw) as { reason?: unknown }) : {};
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : undefined;
    engageEstop(reason);
    const state = getEstopState();
    broadcastEvent(ESTOP_SSE_EVENT, { engaged: true, state });
    json(res, 200, { engaged: true, state });
  } catch (err) {
    json(res, 400, {
      error: {
        message: `无效的请求体: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  }
}

/**
 * DELETE /v1/system/estop — 解除全局急停
 */
async function handleDisengageEstop(
  res: http.ServerResponse,
  broadcastEvent: (event: string, data: unknown) => void
): Promise<void> {
  disengageEstop();
  broadcastEvent(ESTOP_SSE_EVENT, { engaged: false, state: null });
  json(res, 200, { engaged: false, state: null });
}
