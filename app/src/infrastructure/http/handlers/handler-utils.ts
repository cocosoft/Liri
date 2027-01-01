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
 * handler-utils.ts — HTTP handler 通用工具函数
 *
 * 从 LocalHTTPService.ts 提取的公共辅助方法，
 * 供 handlers/ 目录下各领域 handler 文件使用。
 */

import http from 'http';
import path from 'path';

import {
  getLogger,
  recordExpectedAbortErrorMisclassification,
} from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
  isAbortReason,
} from '@openliri/infra/error';
import {
  resolveOutputDir,
  resolveDownloadsDir,
  resolveAttachmentsDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { resolveSandbox } from '@openliri/kernel/spi';
// 2026-10-01 D-200（子批 C）：原**静态**导入 `@modules/sandbox`（app 层）两个符号
// （值 `globalWorkspaceManager` + 枚举 `SandboxPermission`）⇒ `infrastructure -> app` 倒挂。
// 枚举改**相对直连 core 叶子**（同 D-186 四例）；值改经 **core SPI 端口**（`ISandboxPort`，
// 服务层 → core 为下行，合法）。
import { SandboxPermission } from '@openliri/kernel/sandboxPermission.js';

const logger = getLogger('http:handlerUtils');

// ── broadcastEvent DI ────────────────────────────────────────────
// 2026-12-01（packages 独立化 P2）：广播的单例状态迁至 infra
// （`@openliri/infra/utils/eventBroadcast`）—— 原实现让 service / channels 反向 import 本文件。
// 本文件保留同名出口，`LocalHTTPService` 的 `setBroadcastHandler(...)` 接线不变。
import {
  broadcastEvent,
  setBroadcastHandler,
} from '@openliri/infra/utils/eventBroadcast';

export {
  broadcastEvent,
  setBroadcastHandler,
  type BroadcastEventFn,
} from '@openliri/infra/utils/eventBroadcast';

/** compileScheduler.notifyFileChanged 的 DI 机制 */
let notifyFileChangedFn: (() => void) | null = null;

export function setNotifyFileChangedHandler(fn: (() => void) | null): void {
  notifyFileChangedFn = fn;
}

export function notifyFileChanged(): void {
  notifyFileChangedFn?.();
}

// ── Handler 上下文类型 ───────────────────────────────────────────

/**
 * handler 函数可访问的运行上下文
 * 提供发送错误响应、读取请求体、检查文件权限和广播事件的能力
 */
export interface HandlerCtx {
  sendError: (res: http.ServerResponse, err: unknown, status?: number) => void;
  readRequestBody: (req: http.IncomingMessage) => Promise<string>;
  checkFilePathPermission: (
    filePath: string,
    permission: SandboxPermission
  ) => Promise<boolean>;
  broadcastEvent: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * 从 handler-utils 的独立函数创建 HandlerCtx 实例
 * 供 handler 函数使用（无需依赖类实例）
 */
export function createHandlerCtx(): HandlerCtx {
  return {
    sendError,
    readRequestBody,
    checkFilePathPermission,
    broadcastEvent,
  };
}

/**
 * 是否属于**服务端故障**（只有 5xx 才进 ErrorTracker）。
 *
 * 2026-11-11（C1）：4xx 是**预期的客户端结局** —— 例如审批项已被处理后前端再查
 * `GET /v1/inbox/:id` ⇒ 404 `Inbox item not found`。此前一律走 `handleError`，
 * 日志里因此出现 `[api_error] Inbox item not found`（`UNHANDLED_ERROR`, medium），
 * 既污染错误率，也让"未处理错误"失去信号价值。
 */
export function isServerFaultStatus(status: number): boolean {
  return status >= 500;
}

/**
 * 发送 JSON 格式的错误响应
 *
 * 2026-12-12（P2 批次 3）：改为**委托** `sendApiError` —— 412 个调用点的载荷形态一次性
 * 收敛到 `{ error: { code, message } }`，本文件不再是第二套形态的来源。
 * `code` 由状态码派生（见 `apiErrorCodeForStatus`），调用方若要更精确的领域码，
 * 直接用 `sendApiError` 并显式给 `code`。
 *
 * @param res - HTTP 响应对象
 * @param err - 错误信息
 * @param status - HTTP 状态码（默认 500）
 */
/** issue #2556：请求体超限的结构化错误（自动映射 413 payload_too_large） */
export class HttpPayloadTooLargeError extends AppError {
  readonly status = 413;
  declare readonly code: 'payload_too_large';
  constructor(message: string) {
    super(
      message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.LOW,
      'payload_too_large'
    );
    this.name = 'HttpPayloadTooLargeError';
  }
}

export function sendError(
  res: http.ServerResponse,
  err: unknown,
  status = 500
): void {
  const message = err instanceof Error ? err.message : String(err);
  const errStatus =
    err && typeof err === 'object'
      ? (err as { status?: unknown }).status
      : undefined;
  const finalStatus =
    status === 500 &&
    typeof errStatus === 'number' &&
    errStatus >= 400 &&
    errStatus < 600
      ? errStatus
      : status;
  // 上报口径不变：只有 5xx 进 handleError（4xx 的裁定见 isServerFaultStatus 注释）；
  // `sendApiError` 只在 5xx 且传了 cause 时才记账 —— 此处恒传 cause，4xx 仍不记。
  sendApiError(res, {
    status: finalStatus,
    code: apiErrorCodeForStatus(finalStatus),
    message,
    cause: err,
  });
}

/** 状态码 → 机器可读错误码（`sendError` 的默认派生；领域码请显式传 `code`） */
const API_ERROR_CODE_BY_STATUS: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  408: 'request_timeout',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable_entity',
  429: 'rate_limited',
  500: 'internal_error',
  501: 'not_implemented',
  502: 'bad_gateway',
  503: 'service_unavailable',
  504: 'gateway_timeout',
};

/**
 * 由 HTTP 状态码派生错误码。
 *
 * 只服务「调用方没有更具体领域码」的场景（主要是 `sendError`）；有领域语义的端点
 * 应直接 `sendApiError(res, { code: 'session_not_found', ... })`，不要依赖本映射。
 */
export function apiErrorCodeForStatus(status: number): string {
  return (
    API_ERROR_CODE_BY_STATUS[status] ??
    (isServerFaultStatus(status) ? 'internal_error' : 'request_error')
  );
}

/**
 * 结构化 HTTP 错误响应的入参。
 *
 * 形态裁定见 `dev_docs/20261212/错误处理统一治理-方案-20261212.md` §7-D1：
 * 载荷固定为 `{ error: { code, message, details? } }` —— `code` 是**机器可读**标识
 * （前端分支、门禁统计都消费它），`message` 是**人读**文案，`details` 承载结构化附加信息。
 */
export interface ApiErrorInit {
  /** HTTP 状态码 */
  status: number;
  /** 机器可读错误码（如 `internal_error` / `session_not_found`），禁止写成句子 */
  code: string;
  /** 客户端可见文案（5xx 不得回显内部实现细节） */
  message: string;
  /** 结构化附加信息（可选，仅在调用方确有可公开字段时使用） */
  details?: Record<string, unknown>;
  /** 5xx 上报给 ErrorTracker 的原始错误；缺省用 `message` 构造 */
  cause?: unknown;
  /** 5xx 上报时的 module（缺省 `infrastructure:http`） */
  module?: string;
  /** 5xx 上报时的 action（缺省 `api_error`） */
  action?: string;
}

/**
 * 发送**结构化**错误响应（HTTP 错误载荷的唯一构造点）。
 *
 * 与 `sendError` 的差异只有一处：载荷形态从「自由文本 `type`」改为「机器可读 `code`」。
 * 5xx 仍走 `handleError` 上报（4xx 不上报的既有裁定不变，见 `isServerFaultStatus`）。
 *
 * **上报唯一的表达方式**：只有传了 `cause` 才上报。catch 块内若已用更具体的
 * module/action 调过 `handleError`，就**不要**再传 `cause` —— 否则同一错误被记账两次。
 *
 * @param res - HTTP 响应对象
 * @param init - 状态码 / 错误码 / 文案 / 可选细节
 */
export function sendApiError(
  res: http.ServerResponse,
  init: ApiErrorInit
): void {
  const { status, code, message, details, cause, module, action } = init;
  // Task 7 门禁：预期中止本不应进入错误响应边界；一旦被当作 API 错误暴露，计入误分类指标（期望 0）。
  if (cause !== undefined && isAbortReason(cause)) {
    recordExpectedAbortErrorMisclassification();
  }
  if (isServerFaultStatus(status) && cause !== undefined) {
    void handleError(cause, {
      module: module ?? 'infrastructure:http',
      action: action ?? 'api_error',
      context: { code, ...(details ? { details } : {}) },
    });
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: { code, message, ...(details ? { details } : {}) },
    })
  );
}

/**
 * 文件路径权限对应的统一权限内核工具名；非文件类权限不进本入口（fail-closed）。
 */
function resolveFilePathToolName(
  permission: SandboxPermission
): 'file_read' | 'file_write' | null {
  switch (permission) {
    case SandboxPermission.READ_FILE:
      return 'file_read';
    case SandboxPermission.WRITE_FILE:
      return 'file_write';
    default:
      return null;
  }
}

/**
 * 检查文件路径是否允许 HTTP 入口访问。
 *
 * 保留既有白名单/沙箱边界作为输入，最终执行授权委托统一内核
 * `authorizeToolCall`；非交互 HTTP 入口的 `ask` fail-closed 为拒绝。
 *
 * @param filePath - 要检查的文件路径
 * @param permission - 需要的权限类型
 * @returns 是否允许操作
 */
export async function checkFilePathPermission(
  filePath: string,
  permission: SandboxPermission
): Promise<boolean> {
  const toolName = resolveFilePathToolName(permission);
  if (!toolName) {
    logger.warn('文件路径权限检查收到非文件类权限，按 fail-closed 拒绝', {
      module: 'LocalHTTPService',
      context: { permission },
    });
    return false;
  }

  const allowedDirs = [
    resolveOutputDir(),
    resolveDownloadsDir(),
    resolveAttachmentsDir(),
    resolvePyappHome(),
  ];

  const normalizedPath = path.resolve(filePath);
  const { isPathWithin } = require('@openliri/infra/environment');
  const isAllowed = allowedDirs.some((dir) => {
    return isPathWithin(path.resolve(dir), normalizedPath);
  });

  if (!isAllowed) {
    logger.warn(`文件路径不在白名单范围内: ${filePath}`, {
      module: 'LocalHTTPService',
      context: { permission, allowedDirs },
    });
    return false;
  }

  // D-200：原直连 `globalWorkspaceManager.get('default')` ⇒ 改经 core SPI 端口。
  // 语义与端口文档一致：默认工作区**存在但缺权** ⇒ 拒绝；**不存在** ⇒ 放行（保持既有行为）。
  if (resolveSandbox().isWorkspacePermissionDenied(permission)) {
    logger.warn(`工作空间缺少必要权限: ${permission}`, {
      module: 'LocalHTTPService',
      context: { workspaceId: 'default' },
    });
    return false;
  }

  // PERM-2b（2027-01-02）：最终授权委托统一内核；白名单/沙箱约束保留为输入。
  const { authorizeToolCall, getEffectivePermissionRoles, PermissionManager } =
    await import('@openliri/infra/permission');
  const { getRequestPrincipal } =
    await import('@openliri/kernel/identity/requestScope.js');
  const outcome = await authorizeToolCall(PermissionManager.getInstance(), {
    toolName,
    args: { file_path: filePath },
    context: {
      userId: getRequestPrincipal().userId,
      userRoles: getEffectivePermissionRoles(),
      suppressInboxApproval: true,
      metadata: { source: 'http:file-path' },
    },
  });

  if (!outcome.allowed) {
    logger.warn('文件路径未通过统一权限判定', {
      module: 'LocalHTTPService',
      context: {
        permission,
        toolName,
        kind: outcome.kind,
        reason: outcome.reason,
      },
    });
    return false;
  }

  return true;
}

/**
 * 读取 HTTP 请求体并返回字符串
 *
 * @param req - HTTP 请求对象
 * @returns 请求体字符串
 */
export function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_HTTP_BODY_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;

    // N2 修复：JSON 请求体同样加体积上限（原实现无限制，超大 body 可 OOM）
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    if (contentLength > maxBytes) {
      req.destroy();
      reject(
        new HttpPayloadTooLargeError(
          `Request body too large (${contentLength} bytes > ${maxBytes})`
        )
      );
      return;
    }

    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.destroy();
        reject(
          new HttpPayloadTooLargeError(
            `Request body exceeds limit of ${maxBytes} bytes`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

/**
 * 读取 HTTP 请求体并返回原始 Buffer（用于二进制/multipart 解析）
 *
 * P2-9 修复：增加体积上限（默认 100MB），content-length 超限立即拒绝；
 * 流式累积期间超限则销毁连接，防止大文件整包进内存导致 OOM。
 *
 * @param req - HTTP 请求对象
 * @param maxBytes - 请求体大小上限（默认 100MB）
 * @returns 请求体 Buffer
 */
export const MAX_HTTP_BODY_BYTES = 100 * 1024 * 1024;

export function readRawBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_HTTP_BODY_BYTES
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;

    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    if (contentLength > maxBytes) {
      req.destroy();
      reject(
        new HttpPayloadTooLargeError(
          `Request body too large (${contentLength} bytes > ${maxBytes})`
        )
      );
      return;
    }

    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.destroy();
        reject(
          new HttpPayloadTooLargeError(
            `Request body exceeds limit of ${maxBytes} bytes`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

/** multipart/form-data 解析结果 */
export interface MultipartParsedPart {
  /** 字段名称（Content-Disposition name） */
  name: string;
  /** 字段值（文件时为 Buffer，文本时为 string） */
  data: string | Buffer;
  /** 文件名（文件字段可选） */
  filename?: string;
  /** Content-Type（文件字段可选） */
  contentType?: string;
}

/**
 * 简单 multipart/form-data 解析器（无需第三方依赖）
 *
 * 从原始请求体和 Content-Type header 中提取 boundary，
 * 解析出所有表单字段。仅支持单层 flat 结构，不处理嵌套。
 *
 * @param body - 原始请求体 Buffer
 * @param contentType - Content-Type header 值（含 boundary）
 * @returns 解析出的字段列表
 */
export function parseMultipartBody(
  body: Buffer,
  contentType: string
): MultipartParsedPart[] {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!boundaryMatch) {
    throw new Error('无法从 Content-Type 中提取 multipart boundary');
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryDelimiter = Buffer.from(`--${boundary}`);
  const endDelimiter = Buffer.from(`--${boundary}--`);

  const parts: MultipartParsedPart[] = [];
  let searchStart = 0;

  while (searchStart < body.length) {
    // 查找下一个 boundary
    const partStart = body.indexOf(boundaryDelimiter, searchStart);
    if (partStart === -1) break;

    // 跳过 boundary 行和结尾的 CRLF
    const headerStart = body.indexOf(Buffer.from('\r\n'), partStart) + 2;
    if (headerStart < 2) break;

    // 查找头部结束（空行：\r\n\r\n）
    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd === -1) break;

    // 提取头部文本
    const headerSection = body
      .subarray(headerStart, headerEnd)
      .toString('utf-8');

    // 解析 Content-Disposition
    const nameMatch = /name="([^"]*)"/.exec(headerSection);
    const filenameMatch = /filename="([^"]*)"/.exec(headerSection);
    // issue #2555：保留完整 Content-Type 值（含分号后的参数）
    const contentTypeMatch = /^Content-Type:[ \t]*([^\r\n]+)/im.exec(
      headerSection
    );

    // 数据从 headerEnd + 4（跳过 \r\n\r\n）开始
    const dataStart = headerEnd + 4;

    // 查找下一个 boundary 来确定结束
    const nextBoundary = body.indexOf(boundaryDelimiter, dataStart);
    if (nextBoundary === -1) break;

    // 数据结束处：减去末尾的 \r\n
    let dataEnd = nextBoundary;
    if (
      dataEnd > 2 &&
      body[dataEnd - 2] === 0x0d &&
      body[dataEnd - 1] === 0x0a
    ) {
      dataEnd -= 2;
    }

    const rawData = body.subarray(dataStart, dataEnd);

    // issue #2555：按 filename 判定文件字段（Buffer），其余文本字段始终解码为 string
    const part: MultipartParsedPart = {
      name: nameMatch ? nameMatch[1] : '',
      data: filenameMatch ? rawData : rawData.toString('utf-8'),
    };

    if (filenameMatch) part.filename = filenameMatch[1];
    if (contentTypeMatch) part.contentType = contentTypeMatch[1].trim();

    parts.push(part);

    // 检查是否是结束 boundary
    if (
      body
        .subarray(nextBoundary, nextBoundary + endDelimiter.length)
        .equals(endDelimiter)
    ) {
      break;
    }

    searchStart = nextBoundary;
  }

  return parts;
}

/**
 * P0b: 读取 HTTP 请求体（简化版 — 不 reject，静默解析）
 * 适用于 fire-and-forget 场景或不需要错误传播的 handler
 */
export function readBody(req: http.IncomingMessage): Promise<string> {
  // issue #2557：复用 readRequestBody 的统一大小上限与错误处理
  return readRequestBody(req);
}

/**
 * P0b: 发送 JSON 响应（简洁版）
 */
export function json(
  res: http.ServerResponse,
  status: number,
  data: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/**
 * sessionId 格式白名单校验（P0 路径穿越修复）：会话 ID 由 randomUUID() 生成，
 * 允许字母/数字/下划线/连字符，以及渠道会话 id 中的冒号（如 `c2c:` / `group:`）。
 * 拦截 ../、%2e、绝对路径等穿越载荷。路由层拦截 + 存储层双保险共用。
 * 命名说明：避免与 @modules/acp 的 isValidSessionId（ACP 前缀校验）同名冲突。
 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;

export function isValidSessionIdFormat(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId);
}

/** 非法 sessionId 统一 400 响应（路由层拦截用） */
export function sendInvalidSessionId(
  res: http.ServerResponse,
  sessionId: string
): void {
  logger.warn('非法 sessionId 被拦截', { sessionId });
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: { message: 'Invalid session id', type: 'bad_request' },
    })
  );
}
