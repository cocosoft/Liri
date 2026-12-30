/**
 * 办公模块 HTTP API handlers
 * doc / mail / calendar 的 REST 端点
 */

import type http from 'http';
import { isAbsolute as pathIsAbsolute } from 'node:path';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import { handleError } from '@openliri/infra/error/handleError';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import {
  resolveOutputDir,
  resolveTenantDbPath,
} from '@openliri/infra/environment';
// 2026-12-12（P2）：HTTP 错误载荷唯一构造点 —— 本文件历史上有 33 处 5xx 直写
// （`{ code, message }` / `{ error: string }` 混用），统一改由 `sendApiError` 产出。
import { sendApiError } from '@modules/infrastructure';
import { CronJobStore } from '@modules/tasks';
import { CalendarError } from '@openliri/office/calendar/CalendarError';
import { DocError } from '@openliri/office/doc/DocError';
import { MailError } from '@openliri/office/mail/MailError';
import {
  MAX_JSON_BODY_BYTES,
  MAX_UPLOAD_BODY_BYTES,
  mapDocExportFailureToHttp,
  extractCalendarRouteId,
  persistDocExportFile,
} from './officeCoreHelpers';

const logger = getLogger('doc:api');

/**
 * 读取 HTTP 请求体（JSON 文本，带大小上限防内存 DoS）
 */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      body += chunk.toString();
      if (Buffer.byteLength(body) > MAX_JSON_BODY_BYTES) {
        settled = true;
        reject(new Error('请求体超过大小上限'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(body);
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * 读取 HTTP 请求体（二进制，用于文件上传，带大小上限）
 */
function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_UPLOAD_BODY_BYTES) {
        settled = true;
        reject(new Error('上传文件超过大小上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * G-16：从 /v1/mail/:uid[/read] 提取 uid。
 * 用 URL.pathname 解析，避免 query/尾斜杠导致 Number() 得 NaN。
 */
function extractMailUid(req: http.IncomingMessage): number {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const parts = url.pathname.split('/'); // ['', 'v1', 'mail', '<uid>', ...]
  const uid = Number(parts[3]);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new MailError('INVALID_UID', '无效的邮件 uid');
  }
  return uid;
}

/**
 * 邮件路由错误统一响应：MailError 按错误码映射 400（禁止文案匹配），
 * 其它未知异常上报并返回 500 通用错误。
 */
async function respondMailRouteError(
  res: http.ServerResponse,
  err: unknown,
  moduleName: string,
  action: string,
  fallbackMessage: string
): Promise<void> {
  if (err instanceof MailError) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 400, message: err.message }));
    return;
  }
  await handleError(err, { module: moduleName, action });
  sendApiError(res, {
    status: 500,
    code: 'internal_error',
    message: fallbackMessage,
  });
}

/**
 * 简单 multipart/form-data 解析（提取单个文件字段）
 * 返回 { filename, content }；无文件字段时返回 null
 */
function parseMultipartFile(
  body: Buffer,
  contentType: string
): { filename: string; content: Buffer } | null {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  const boundary = `--${m[1] || m[2]}`;

  const headerEnd = body.indexOf('\r\n\r\n');
  if (headerEnd === -1) return null;

  const header = body.subarray(0, headerEnd).toString('utf-8');
  const fileMatch = /filename="([^"]*)"/i.exec(header);
  if (!fileMatch) return null;
  const filename = fileMatch[1];

  const contentStart = headerEnd + 4;
  const boundaryEnd = body.indexOf(`\r\n${boundary}`, contentStart);
  const content =
    boundaryEnd === -1
      ? body.subarray(contentStart)
      : body.subarray(contentStart, boundaryEnd);
  return { filename, content };
}

// ==================== doc 模块 API ====================

/**
 * 处理 GET /v1/officecli/status
 * 获取 OfficeCLI 安装状态（检测结果 + 安装进度 + 版本约束）
 */
export async function handleOfficeCLIStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getOfficeCliStatus } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await getOfficeCliStatus();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取 OfficeCLI 状态失败',
    });
  }
}

/**
 * 处理 POST /v1/officecli/install — 需要 admin 权限（执行系统安装脚本）
 * 触发 OfficeCLI 异步安装
 */
export async function handleOfficeCLIInstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '安装操作需要 admin 权限' } })
      );
      return;
    }

    const { installOfficeCli } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await installOfficeCli();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_install',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'OfficeCLI 安装失败',
    });
  }
}

/**
 * 处理 POST /v1/officecli/install/cancel — 需要 admin 权限
 * 取消正在进行的 OfficeCLI 安装（未在安装中时为幂等空操作）
 */
export async function handleOfficeCLICancel(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '取消安装操作需要 admin 权限' } })
      );
      return;
    }

    const { cancelOfficeCliInstall } =
      await import('@openliri/office/doc/api/docApiService');
    const status = await cancelOfficeCliInstall();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: status }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'officecli_cancel',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '取消 OfficeCLI 安装失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/status
 * 获取文档模块状态（OfficeCLI 安装情况、连接状态、工具数、模板数）
 */
export async function handleDocStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    // 懒加载触发：模块在延迟阶段可能尚未初始化，首次访问时触发 onReady()
    const statusBefore = doc.getStatus();
    if (statusBefore === 'uninitialized') {
      logger.info('DocModule 未初始化，触发延迟加载');
      await doc.onReady();
    }

    // 诊断：输出 MCPServerManager 中所有已注册服务器
    try {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      const mgr = getMCPServerManager();
      const serverNames = mgr.listServers();
      const officecliServer = mgr.getServer('officecli');
      logger.info('DocModule 状态诊断', {
        statusBefore,
        mcpServers: serverNames,
        officecliFound: !!officecliServer,
        officecliServerType: officecliServer ? typeof officecliServer : 'null',
      });
    } catch (diagErr) {
      logger.warn('MCP 诊断失败', { error: String(diagErr) });
    }

    // 动态刷新 MCP 状态：即使用户通过 UI 连接 officecli，也能自动修正状态
    await doc.refreshMCPStatus();

    const capabilities = doc.getCapabilities();
    const statusAfter = capabilities.status;

    logger.info('DocModule 状态返回', {
      statusBefore: statusBefore || doc.getStatus(),
      statusAfter,
      installed: capabilities.officeCliInfo.installed,
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_status' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取状态失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/capabilities
 * 获取可用 Office 能力列表
 */
export async function handleDocCapabilities(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { getDocCapabilitiesSnapshot } =
      await import('@openliri/office/doc/api/docApiService');
    const capabilities = getDocCapabilitiesSnapshot(doc.getStatus());

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(capabilities));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_capabilities' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取能力列表失败',
    });
  }
}

/**
 * 处理 POST /v1/doc/detect — 需要 admin 权限（修改 MCP 配置）
 * 手动触发 OfficeCLI 重新检测
 */
export async function handleDocDetect(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // G-21：触发 CLI 检测会修改 MCP 配置，需 admin 权限（复用统一鉴权，无 token 本地回环放行）
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '检测操作需要 admin 权限' } })
      );
      return;
    }

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { detectOfficeCliState } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await detectOfficeCliState({
      refreshMcpStatus: () => doc.refreshMCPStatus(),
      getCapabilities: () => doc.getCapabilities(),
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_detect' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '检测失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/templates/remote
 * 列出远程模板注册表模板（?refresh=1 强制刷新；?q= 按名称/描述/标签过滤）
 */
export async function handleDocRemoteTemplatesList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();

    const rawUrl = req.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const params = new URLSearchParams(
      queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : ''
    );
    const refresh =
      params.get('refresh') === '1' || params.get('refresh') === 'true';
    const q = params.get('q') ?? undefined;
    const result = await doc.remoteTemplateRegistry.list({
      ...(refresh ? { refresh: true } : {}),
      ...(q ? { query: q } : {}),
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: result }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_templates_list',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message =
      err instanceof Error ? err.message : '获取远程模板注册表失败';
    sendApiError(res, {
      status: code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED' ? 502 : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/templates/remote/install — 需要 admin 权限（下载并安装远程模板）
 * 请求体：{ "name": "<模板名>" }
 */
export async function handleDocRemoteTemplateInstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '安装远程模板需要 admin 权限' } })
      );
      return;
    }
    const raw = await readBody(req);
    let name = '';
    try {
      const body = JSON.parse(raw || '{}') as { name?: unknown };
      if (typeof body.name === 'string') name = body.name.trim();
    } catch {
      // @ignore-catch — 非法 JSON 统一走下方 400 校验错误
    }
    if (!name) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: '请求体缺少模板名 name',
      });
      return;
    }
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();
    const meta = await doc.remoteTemplateRegistry.install(name);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({ code: 200, message: 'ok', data: { template: meta } })
    );
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_template_install',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message = err instanceof Error ? err.message : '安装远程模板失败';
    sendApiError(res, {
      status: code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED' ? 502 : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/templates/remote/uninstall — 需要 admin 权限（卸载已安装的远程模板）
 * 请求体：{ "name": "<模板名>" }
 */
export async function handleDocRemoteTemplateUninstall(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkAdminRequest } =
      await import('../../../infrastructure/http/handlers/auth-handlers');
    const adminCheck = checkAdminRequest(req);
    if (adminCheck !== 'ok') {
      res.writeHead(adminCheck === 'unauthorized' ? 401 : 403, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({ error: { message: '卸载远程模板需要 admin 权限' } })
      );
      return;
    }
    const raw = await readBody(req);
    let name = '';
    try {
      const body = JSON.parse(raw || '{}') as { name?: unknown };
      if (typeof body.name === 'string') name = body.name.trim();
    } catch {
      // @ignore-catch — 非法 JSON 统一走下方 400 校验错误
    }
    if (!name) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_request',
        message: '请求体缺少模板名 name',
      });
      return;
    }
    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    if (doc.getStatus() === 'uninitialized') await doc.onReady();
    const result = doc.remoteTemplateRegistry.uninstall(name);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: result }));
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_remote_template_uninstall',
    });
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'doc_template_registry_error';
    const message = err instanceof Error ? err.message : '卸载远程模板失败';
    sendApiError(res, {
      status:
        code === 'DOC_TEMPLATE_REGISTRY_FETCH_FAILED'
          ? 502
          : code === 'DOC_TEMPLATE_NOT_INSTALLED'
            ? 404
            : 400,
      code,
      message,
    });
  }
}

/**
 * 处理 POST /v1/doc/undo
 * 撤销最近一次文档编辑（阶段 2：可选 `version` 按多级历史回滚）
 */
/**
 * 历史目标解析：绝对路径直接使用；相对文件名按 output 目录解析（防遍历）。
 * 返回 null 表示相对路径非法（越界等），由调用方返回 400。
 */
async function resolveHistoryTarget(rawTarget: string): Promise<string | null> {
  if (pathIsAbsolute(rawTarget)) return rawTarget;
  const { resolveDocPathWithin } =
    await import('@openliri/office/doc/api/docApiService');
  try {
    return await resolveDocPathWithin(rawTarget);
  } catch {
    // @ignore-catch — 相对路径越界/非法 ⇒ 由调用方返回 400（不向上抛 500）
    return null;
  }
}

/**
 * 处理 GET /v1/doc/history?target=...
 * 查询文件的多级历史版本列表（version 索引与 POST /v1/doc/undo 一致）。
 */
export async function handleDocHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const rawTarget = (url.searchParams.get('target') ?? '').trim();
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待查询历史版本的文件路径或文件名',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }
    const { listDocHistory } =
      await import('@openliri/office/doc/api/docApiService');
    const entries = listDocHistory(target);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, target, entries }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_history' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '历史版本查询失败',
    });
  }
}

export async function handleDocUndo(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    const body = JSON.parse(raw) as { target?: unknown; version?: unknown };
    const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待撤销的文件路径',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }
    let version: number | undefined;
    if (body.version !== undefined && body.version !== null) {
      if (
        typeof body.version !== 'number' ||
        !Number.isInteger(body.version) ||
        body.version < 0
      ) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_argument',
          message: 'version 必须是非负整数（0=最近一次）',
        });
        return;
      }
      version = body.version;
    }

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();

    const { undoDocEdit } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await undoDocEdit(
      doc.executionGuardian,
      target,
      version === undefined ? undefined : { version }
    );

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, ...result }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_undo' });
    const errorCode = (err as { errorCode?: string })?.errorCode;
    if (errorCode === 'DOC_NO_BACKUP') {
      sendApiError(res, {
        status: 404,
        code: 'DOC_NO_BACKUP',
        message: err instanceof Error ? err.message : '无可用备份，无法撤销',
      });
      return;
    }
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '撤销失败',
    });
  }
}

/**
 * 处理 POST /v1/doc/edit
 * 预览工具栏直连 office:edit：显式用户动作，覆盖当前文件前写入多级历史备份。
 */
export async function handleDocEdit(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendApiError(res, {
          status: 400,
          code: 'invalid_body',
          message: '请求体必须是 JSON 对象',
        });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      // @ignore-catch — 非法 JSON 属于客户端输入错误，由下方统一返回 400
      sendApiError(res, {
        status: 400,
        code: 'invalid_json',
        message: '请求体不是合法 JSON',
      });
      return;
    }
    const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
    if (!rawTarget) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 必填：待编辑的文件路径或文件名',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawTarget);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'target 路径非法',
      });
      return;
    }

    const input: Record<string, unknown> = {
      ...body,
      file_path: target,
      save_mode: 'overwrite',
    };
    delete input.target;
    delete input.output_path;

    const { createOfficeEditTool } =
      await import('@openliri/office/doc/edit/OfficeEditTool');
    const { getEmptyToolUseContext } =
      await import('@openliri/infra/utils/toolContract/ToolUseContext');
    const context = getEmptyToolUseContext() as ToolUseContext;
    context.sessionId = 'office-toolbar';
    context.policyContext = { autoApproved: true };

    const result = await createOfficeEditTool().execute(input, context);
    const data = (result.data ?? {}) as Record<string, unknown>;
    if (result.status !== 'success') {
      const failureKind =
        typeof data.failureKind === 'string' ? data.failureKind : 'tool_error';
      const message =
        result.errorOutput ||
        (typeof data.error === 'string' ? data.error : '') ||
        '编辑失败';
      sendApiError(res, {
        status:
          failureKind === 'permission_denied'
            ? 403
            : failureKind === 'not_found'
              ? 404
              : 400,
        code: failureKind,
        message,
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success: true,
        filePath: typeof data.filePath === 'string' ? data.filePath : target,
        op: typeof data.op === 'string' ? data.op : '',
        output: result.output ?? '',
        ...(data.changeSummary ? { changeSummary: data.changeSummary } : {}),
        ...(data.fallback ? { fallback: data.fallback } : {}),
        ...(data.diffRef ? { diffRef: data.diffRef } : {}),
      })
    );
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_edit' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '编辑失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/graph?path=budget.xlsx
 * 查询文档引用图
 */
export async function handleDocGraph(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const docPath = url.searchParams.get('path') || '';

    const { getDocumentGraphData } =
      await import('@openliri/office/doc/api/docApiService');
    const result = await getDocumentGraphData(docPath);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_graph' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '查询文档图失败',
    });
  }
}

/**
 * 处理 PATCH /v1/mail/:id/read
 * 标记邮件已读/未读
 */
export async function handleMailPatchRead(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);
    const body = JSON.parse(await readBody(req));
    const read = body.read === true;

    const { markMailReadByUid } =
      await import('@openliri/office/mail/api/mailApiService');
    await markMailReadByUid(uid, read);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: read ? '已标记为已读' : '已标记为未读',
      })
    );
  } catch (err) {
    await respondMailRouteError(
      res,
      err,
      'mail:api',
      'mail_patch_read',
      '标记已读失败'
    );
  }
}

/**
 * 处理 GET /v1/mail/search
 * 搜索邮件
 */
export async function handleMailSearch(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const q = url.searchParams.get('q') || '';
    const limit = parseInt(url.searchParams.get('limit') || '20');

    const { searchMail } =
      await import('@openliri/office/mail/api/mailApiService');
    const mails = await searchMail(q, limit);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_search' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '邮件搜索失败',
    });
  }
}

// ==================== mail 已发送 API ====================

/**
 * 处理 GET /v1/mail/status
 * 获取邮件模块状态
 */
export async function handleMailStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { MailModule } = await import('../../mail/MailModule');
    const mail = MailModule.getInstance();
    const capabilities = await mail.refreshCapabilities();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_status' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取邮件状态失败',
    });
  }
}

// ==================== calendar 模块 API ====================

/**
 * 处理 GET /v1/calendar/status
 * 获取日历模块状态
 */
export async function handleCalendarStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { CalendarModule } = await import('../../calendar/CalendarModule');
    const cal = CalendarModule.getInstance();
    const capabilities = cal.getCapabilities();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取日历状态失败',
    });
  }
}

// ==================== mail 配置 + 发送 + 收件箱 API ====================

/**
 * 处理 POST /v1/mail/config
 * 保存邮箱配置（密码加密存储 + IMAP 连通性测试）
 */
export async function handleMailConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { saveMailConfig } =
      await import('@openliri/office/mail/api/mailApiService');
    const outcome = await saveMailConfig(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮箱配置已保存',
        data: { accountCount: outcome.accountCount },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_config' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '保存邮箱配置失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/config
 * 读取邮箱配置（脱敏，不返回密码）
 */
export async function handleMailConfigRead(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { readMailConfig } =
      await import('@openliri/office/mail/api/mailApiService');
    const safeAccounts = await readMailConfig();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: 'ok',
        data: { accounts: safeAccounts },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_config_read' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取邮箱配置失败',
    });
  }
}

/**
 * 处理 DELETE /v1/mail/config
 * 清除邮箱配置
 */
export async function handleMailConfigDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const accountId = url.searchParams.get('accountId') || undefined;
    const { deleteMailConfig } =
      await import('@openliri/office/mail/api/mailApiService');
    const result = await deleteMailConfig(accountId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: accountId ? '邮箱账户已删除' : '邮箱配置已清除',
        data: result,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'mail:api',
      action: 'mail_config_delete',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '清除邮箱配置失败',
    });
  }
}

/**
 * 处理 POST /v1/mail/send
 * 用户面发送邮件
 */
export async function handleMailSend(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { sendMailFromApi } =
      await import('@openliri/office/mail/api/mailApiService');
    const outcome = await sendMailFromApi(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮件已发送',
        data: outcome.result,
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_send' });
    const message = (err as Error).message || '';
    const code =
      err instanceof MailError &&
      (err.code === 'AUTH_FAILED' || err.code === 'NOT_CONFIGURED')
        ? 400
        : 500;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code, message: `发送失败：${message}` }));
  }
}

/**
 * 处理 DELETE /v1/mail/:id
 * 删除邮件（IMAP 删除 + 本地缓存移除）
 */
export async function handleMailDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);

    const { deleteMailByUid } =
      await import('@openliri/office/mail/api/mailApiService');
    await deleteMailByUid(uid);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮件已删除',
      })
    );
  } catch (err) {
    await respondMailRouteError(
      res,
      err,
      'mail:api',
      'mail_delete',
      '删除邮件失败'
    );
  }
}

/**
 * 处理 POST /v1/mail/refresh
 * 手动刷新收件箱（重新拉取 IMAP）
 */
export async function handleMailRefresh(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { refreshMailInbox } =
      await import('@openliri/office/mail/api/mailApiService');
    const count = await refreshMailInbox();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '收件箱已刷新',
        data: { count },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_refresh' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '刷新收件箱失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/inbox
 * 读取收件箱
 */
export async function handleMailInbox(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const limit = parseInt(url.searchParams.get('limit') || '20');

    const { listMailInbox } =
      await import('@openliri/office/mail/api/mailApiService');
    const mails = await listMailInbox(limit);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    // 未配置邮箱账户时返回空收件箱（非错误状态）；按 MailError.code 分类而非文案
    const notConfigured =
      err instanceof MailError &&
      (err.code === 'NOT_CONFIGURED' || err.code === 'AUTH_FAILED');
    if (notConfigured) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 200,
          message: '未配置邮箱账户',
          data: { mails: [] },
        })
      );
      return;
    }
    await handleError(err, { module: 'mail:api', action: 'mail_inbox' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取收件箱失败',
    });
  }
}

/**
 * issue #682：处理 GET /v1/mail/:uid
 * 读取单封邮件完整正文与附件元数据
 */
export async function handleMailDetail(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);
    const { getMailDetail } =
      await import('@openliri/office/mail/api/mailApiService');
    const mail = await getMailDetail(uid);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mail } }));
  } catch (err) {
    await respondMailRouteError(
      res,
      err,
      'mail:api',
      'mail_detail',
      '读取邮件详情失败'
    );
  }
}

/**
 * issue #682：处理 GET /v1/mail/:uid/attachments/:part
 * 按需下载单个附件（字节流）
 */
export async function handleMailAttachmentDownload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const segments = url.pathname.split('/');
    const rawPart =
      segments[4] === 'attachments'
        ? segments[5]
        : url.searchParams.get('part') || '';
    if (!rawPart) {
      throw new MailError('INVALID_ATTACHMENT', '无效的附件 part');
    }
    const part = decodeURIComponent(rawPart);
    if (!/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
      throw new MailError('INVALID_ATTACHMENT', '无效的附件 part');
    }
    const { downloadMailAttachment } =
      await import('@openliri/office/mail/api/mailApiService');
    const attachment = await downloadMailAttachment(uid, part);
    res.writeHead(200, {
      'Content-Type': attachment.contentType || 'application/octet-stream',
      'Content-Length': String(attachment.buffer.length),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
    });
    res.end(attachment.buffer);
  } catch (err) {
    await respondMailRouteError(
      res,
      err,
      'mail:api',
      'mail_attachment_download',
      '下载附件失败'
    );
  }
}

/**
 * 处理 GET /v1/mail/sent
 * 已发送邮件列表
 */
export async function handleMailSent(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 20;
    const { listSentMails } =
      await import('@openliri/office/mail/api/mailApiService');
    const mails = await listSentMails(undefined, limit);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_sent' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取已发送失败',
    });
  }
}

// ==================== calendar 事件 API ====================

/**
 * 处理 GET /v1/calendar/events
 * 日程列表（支持 ?from=&to=&q= 查询参数）
 */
export async function handleCalendarList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const q = url.searchParams.get('q') || '';

    const { listCalendarEvents } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const events = await listCalendarEvents({ from, to, q });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { events } }));
  } catch (err) {
    await handleError(err, { module: 'calendar:api', action: 'calendar_list' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取日程列表失败',
    });
  }
}

/**
 * 处理 POST /v1/calendar/events
 * 添加日程
 */
export async function handleCalendarAdd(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { addCalendarEvent } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await addCalendarEvent(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '日程已添加',
        data: { event: outcome.event },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'calendar:api', action: 'calendar_add' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '添加日程失败',
    });
  }
}

/**
 * 日历路由错误统一响应：CalendarError 按错误码映射 400/404（禁止文案匹配），
 * 其它未知异常上报并返回 500 通用错误。
 */
async function respondCalendarRouteError(
  res: http.ServerResponse,
  err: unknown,
  moduleName: string,
  action: string,
  fallbackMessage: string
): Promise<void> {
  if (err instanceof CalendarError) {
    const status = err.code === 'NOT_FOUND' ? 404 : 400;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ code: status, message: err.message }));
    return;
  }
  await handleError(err, { module: moduleName, action });
  sendApiError(res, {
    status: 500,
    code: 'internal_error',
    message: fallbackMessage,
  });
}

/**
 * 处理 PUT /v1/calendar/events/:id
 * 更新日程
 */
export async function handleCalendarUpdate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // N-9：用 URL.pathname 提取 id，避免 query/尾斜杠污染（否则白名单校验 500）
    const id = extractCalendarRouteId(req, '/v1/calendar/events/');
    const body = JSON.parse(await readBody(req));

    const { updateCalendarEvent } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await updateCalendarEvent(id, body);
    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '日程已更新', data: { id } }));
  } catch (err) {
    await respondCalendarRouteError(
      res,
      err,
      'calendar:api',
      'calendar_update',
      '更新日程失败'
    );
  }
}

/**
 * 处理 DELETE /v1/calendar/events/:id
 * 删除日程
 */
export async function handleCalendarDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // N-9：用 URL.pathname 提取 id，避免 query 污染
    const id = extractCalendarRouteId(req, '/v1/calendar/events/');

    const { deleteCalendarEvent } =
      await import('@openliri/office/calendar/api/calendarApiService');
    await deleteCalendarEvent(id);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '日程已删除', data: { id } }));
  } catch (err) {
    await respondCalendarRouteError(
      res,
      err,
      'calendar:api',
      'calendar_delete',
      '删除日程失败'
    );
  }
}

// ==================== 文档下载 API ====================

/**
 * 处理 POST /v1/doc/create
 * 创建文档：full（officecli 可用）与 degraded（officecli 缺失，走内置原生生成）均可创建，
 * 仅模块未就绪 / 类型非法时拒绝（OFF-20：与 doc_generate 的原生回退语义对齐）
 */
export async function handleDocCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    const { createDocFromApi } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await createDocFromApi(body, () => doc.getCapabilities());

    if (!outcome.ok) {
      if (outcome.reason === 'invalid-type') {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ code: 400, message: outcome.message }));
        return;
      }
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: '文档模块未就绪，请稍后重试',
      });
      return;
    }

    // 文档创建通过 AI 聊天流程处理（degraded 时由内置原生生成器兜底）
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: outcome.degraded
          ? '文档模块就绪（OfficeCLI 未安装，使用内置原生生成）'
          : '文档模块就绪',
        data: {
          type: outcome.type,
          template: outcome.template,
          degraded: outcome.degraded === true,
          hint: outcome.degraded
            ? '请在聊天界面中使用 AI 创建文档；OfficeCLI 未安装，将使用内置原生生成器（高级版式/编辑/渲染不可用）'
            : '请在聊天界面中使用 AI 创建文档',
        },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_create' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '文档创建失败，请稍后重试',
    });
  }
}

/**
 * 文档路由错误统一响应：DocError 按错误码映射 400（禁止文案匹配），
 * 其它未知异常上报并返回 500 通用错误。
 */
async function respondDocRouteError(
  res: http.ServerResponse,
  err: unknown,
  moduleName: string,
  action: string,
  fallbackMessage: string
): Promise<void> {
  if (err instanceof DocError) {
    const status = 400;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify({ code: status, message: err.message }));
    return;
  }
  await handleError(err, { module: moduleName, action });
  sendApiError(res, {
    status: 500,
    code: 'internal_error',
    message: fallbackMessage,
  });
}

/**
 * 处理 POST /v1/doc/rename
 * BUG-1 修复：重命名 output 目录内的文档
 */
export async function handleDocRename(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req)) as {
      name?: string;
      newName?: string;
    };
    const { renameDocument } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await renameDocument(body);
    if (!outcome.ok) {
      const status =
        outcome.reason === 'not-found'
          ? 404
          : outcome.reason === 'already-exists'
            ? 409
            : 400;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          code: status,
          message: outcome.message,
          ...(outcome.reason === 'already-exists'
            ? { error: { code: 'conflict', message: outcome.message } }
            : {}),
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '文档已重命名' }));
  } catch (err) {
    await respondDocRouteError(res, err, 'doc:api', 'doc_rename', '重命名失败');
  }
}

/**
 * 处理 DELETE /v1/doc/delete?file=xxx
 * BUG-1 修复：删除 output 目录内的文档
 */
export async function handleDocDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const file = url.searchParams.get('file') || '';
    const { deleteDocumentFile } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await deleteDocumentFile(file);
    if (!outcome.ok) {
      const status = outcome.reason === 'not-found' ? 404 : 400;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ code: status, message: outcome.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '文档已删除' }));
  } catch (err) {
    await respondDocRouteError(res, err, 'doc:api', 'doc_delete', '删除失败');
  }
}

/**
 * 处理 POST /v1/doc/upload（multipart/form-data，字段名 file）
 * BUG-1 修复：上传文档到 output 目录
 */
export async function handleDocUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 400,
          message: '请使用 multipart/form-data 上传',
        })
      );
      return;
    }

    const body = await readBodyBuffer(req);
    const parsed = parseMultipartFile(body, contentType);
    if (!parsed || !parsed.filename) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 400,
          message: '未找到上传文件（字段名应为 file）',
        })
      );
      return;
    }

    const { uploadDocumentFile } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await uploadDocumentFile({
      filename: parsed.filename,
      content: parsed.content,
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '文档已上传',
        data: { file: outcome.file },
      })
    );
  } catch (err) {
    await respondDocRouteError(res, err, 'doc:api', 'doc_upload', '上传失败');
  }
}

// ==================== 文档下载 API ====================

/**
 * 处理 GET /v1/doc/download?file=report.docx
 * 返回文档文件二进制流（供前端预览使用）
 */
export async function handleDocDownload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const file = url.searchParams.get('file') || '';

    const { prepareDocDownload } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await prepareDocDownload(file);
    if (!outcome.ok) {
      const status =
        outcome.reason === 'missing-file'
          ? 400
          : outcome.reason === 'forbidden'
            ? 403
            : 404;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ code: status, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': outcome.contentType });
    res.end(outcome.content);
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_download' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '文件下载失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/export 与 /v1/doc/print（打印 = 内联 PDF，与导出同源）
 * 查询参数：file、format（默认 pdf）、page、dpi、sheet、range
 */
async function handleDocExportOrPrint(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  inline: boolean
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const file = url.searchParams.get('file') || '';
    const format = inline ? 'pdf' : url.searchParams.get('format') || 'pdf';
    const { prepareDocExport } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await prepareDocExport(file, {
      format,
      ...(url.searchParams.get('page')
        ? { page: url.searchParams.get('page')! }
        : {}),
      ...(url.searchParams.get('dpi')
        ? { dpi: url.searchParams.get('dpi')! }
        : {}),
      ...(url.searchParams.get('sheet')
        ? { sheet: url.searchParams.get('sheet')! }
        : {}),
      ...(url.searchParams.get('range')
        ? { range: url.searchParams.get('range')! }
        : {}),
      ...(url.searchParams.get('pages')
        ? { pages: url.searchParams.get('pages')! }
        : {}),
    });
    if (!outcome.ok) {
      if (outcome.reason !== 'export-failed') {
        const status =
          outcome.reason === 'missing-file'
            ? 400
            : outcome.reason === 'forbidden'
              ? 403
              : 404;
        sendApiError(res, {
          status,
          code:
            outcome.reason === 'missing-file'
              ? 'invalid_request'
              : outcome.reason === 'forbidden'
                ? 'forbidden'
                : 'not_found',
          message: outcome.message,
        });
        return;
      }
      sendApiError(res, mapDocExportFailureToHttp(outcome));
      return;
    }
    const persistParam = url.searchParams.get('persist');
    if (!inline && (persistParam === '1' || persistParam === 'true')) {
      const saved = persistDocExportFile({
        fileName: outcome.fileName,
        content: outcome.content,
        format,
        outputDir: resolveOutputDir(),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          file: saved.file,
          filePath: saved.filePath,
          format,
          bytes: saved.bytes,
        })
      );
      return;
    }
    const safeName = outcome.fileName.replace(/["\\\r\n]/g, '_');
    const headers: Record<string, string> = {
      'Content-Type': outcome.contentType,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(outcome.fileName)}`,
      'X-Office-Bytes': String(outcome.content.length),
      'Cache-Control': 'no-store',
    };
    if (outcome.pageCount !== undefined) {
      headers['X-Office-Page-Count'] = String(outcome.pageCount);
    }
    if (outcome.missingFonts && outcome.missingFonts.length > 0) {
      headers['X-Office-Missing-Fonts'] = encodeURIComponent(
        outcome.missingFonts.join(', ')
      );
    }
    res.writeHead(200, headers);
    res.end(outcome.content);
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_export' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '导出失败',
    });
  }
}

/** 处理 GET /v1/doc/export?file=&format=pdf|png|docx|xlsx|pptx|csv|txt */
export async function handleDocExport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  await handleDocExportOrPrint(req, res, false);
}

/** 处理 GET /v1/doc/print?file= ，内联返回 PDF 供前端预览/打印 */
export async function handleDocPrint(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  await handleDocExportOrPrint(req, res, true);
}

/**
 * 处理 GET /v1/calendar/export/:id
 * 导出 .ics 文件
 */
export async function handleCalendarExport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractCalendarRouteId(req, '/v1/calendar/export/');

    const { exportCalendarIcs } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const filePath = await exportCalendarIcs(id);

    const fs = await import('fs');
    const content = fs.readFileSync(filePath, 'utf-8');

    res.writeHead(200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${id}.ics"`,
    });
    res.end(content);
  } catch (err) {
    await respondCalendarRouteError(
      res,
      err,
      'calendar:api',
      'calendar_export',
      '导出失败'
    );
  }
}

/**
 * 处理 PATCH /v1/calendar/events/:id/status
 * 更新日程状态（pending → completed/cancelled/in_progress 等）
 */
export async function handleCalendarUpdateStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractCalendarRouteId(req, '/v1/calendar/events/', '/status');
    const body = JSON.parse(await readBody(req));

    const { updateCalendarEventStatus } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await updateCalendarEventStatus(id, body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '状态已更新',
        data: { event: outcome.event },
      })
    );
  } catch (err) {
    await respondCalendarRouteError(
      res,
      err,
      'calendar:api',
      'calendar_update_status',
      '更新状态失败'
    );
  }
}

/**
 * 处理 POST /v1/calendar/events/batch-status
 * 批量更新日程状态
 */
export async function handleCalendarBatchStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { batchUpdateCalendarStatus } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await batchUpdateCalendarStatus(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '批量状态更新完成',
        data: { updated: outcome.updated, total: outcome.total },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_batch_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '批量更新状态失败',
    });
  }
}

/**
 * 处理 GET /v1/calendar/overdue-check
 * 触发超时检测，将过期的 pending 事件标记为 overdue
 */
export async function handleCalendarOverdueCheck(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkCalendarOverdue } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const overdueIds = await checkCalendarOverdue();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '超时检测完成',
        data: { overdueCount: overdueIds.length, overdueIds },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_overdue_check',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '超时检测失败',
    });
  }
}

/**
 * 处理 GET /v1/calendar/merged
 * 聚合三种数据源：手动日程 + Cron 定时任务 + AI 日程
 */
export async function handleCalendarMerged(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');
    const timezone = url.searchParams.get('timezone') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;

    if (!start || !end) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: '缺少 start 或 end 参数' }));
      return;
    }

    const { getMergedCalendarEvents } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const result = await getMergedCalendarEvents(
      { start, end, timezone, q },
      {
        createCronJobStore: () => new CronJobStore(resolveTenantDbPath()),
      }
    );
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: 'OK',
        data: result,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_merged',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取聚合日历数据失败',
    });
  }
}
