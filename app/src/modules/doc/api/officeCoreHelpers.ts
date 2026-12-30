/**
 * Office/文档 HTTP 共享 body 与 multipart 解析辅助（P2 切片 56 / issue #1811 自 officeHandlers.ts 抽出）
 */
import type http from 'http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { isPathWithin } from '@openliri/infra/environment';

export const officeLogger = getLogger('doc:api');

/** G-15：JSON 请求体大小上限（office 接口均为小型配置/事件数据） */
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
/** G-15：文件上传 body 大小上限（docx 等文档） */
export const MAX_UPLOAD_BODY_BYTES = 50 * 1024 * 1024;

/**
 * 读取 HTTP 请求体（JSON 文本，带大小上限防内存 DoS）
 */
export function readBody(req: http.IncomingMessage): Promise<string> {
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
export function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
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
export function extractMailUid(req: http.IncomingMessage): number {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const parts = url.pathname.split('/'); // ['', 'v1', 'mail', '<uid>', ...]
  const uid = Number(parts[3]);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error('无效的邮件 uid');
  }
  return uid;
}

/**
 * 简单 multipart/form-data 解析（提取单个文件字段）
 * 返回 { filename, content }；无文件字段时返回 null
 */
export function parseMultipartFile(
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

export function extractCalendarRouteId(
  req: http.IncomingMessage,
  prefix: string,
  suffix = ''
): string {
  const url = new URL(
    req.url!,
    `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
  );
  let rest = url.pathname.split(prefix)[1] ?? '';
  rest = rest.replace(/\/+$/, '');
  if (suffix && rest.endsWith(suffix)) {
    rest = rest.slice(0, -suffix.length);
  }
  return rest;
}

interface RenderErrorMapping {
  status: number;
  code: string;
}

const RENDER_ERROR_MAPPING: Record<string, RenderErrorMapping> = {
  RENDER_BACKEND_UNAVAILABLE: { status: 503, code: 'engine_unavailable' },
  RENDER_TIMEOUT: { status: 504, code: 'timeout' },
  RENDER_UNSUPPORTED_FORMAT: { status: 400, code: 'unsupported_format' },
  RENDER_INVALID_ARGUMENT: { status: 400, code: 'invalid_argument' },
  RENDER_PAGE_RANGE_INVALID: { status: 400, code: 'invalid_argument' },
  RENDER_FILE_NOT_FOUND: { status: 404, code: 'not_found' },
  RENDER_INPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
  RENDER_OUTPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
  RENDER_CORRUPT: { status: 422, code: 'corrupt_file' },
  RENDER_ENCRYPTED: { status: 422, code: 'password_protected' },
};

const FALLBACK_MAPPING: RenderErrorMapping = {
  status: 500,
  code: 'export_failed',
};

export interface DocExportFailureOutcome {
  code: string;
  message: string;
}

export interface DocExportHttpError {
  status: number;
  code: string;
  message: string;
}

export interface PersistedDocExportFile {
  file: string;
  filePath: string;
  bytes: number;
}

/**
 * #684：将导出内容保存到输出目录，冲突时追加 -1/-2 后缀；路径经 isPathWithin 约束。
 */
export function persistDocExportFile(input: {
  fileName: string;
  content: Buffer;
  format: string;
  outputDir: string;
}): PersistedDocExportFile {
  const raw = input.fileName || `export.${input.format || 'bin'}`;
  const safeBase = basename(raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  const fallbackExt = `.${(input.format || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin'}`;
  let safeName = safeBase || `export${fallbackExt}`;
  if (!extname(safeName)) safeName += fallbackExt;
  const outputRoot = resolve(input.outputDir);
  const stem = safeName.slice(0, safeName.length - extname(safeName).length);
  const ext = extname(safeName);
  let target = join(outputRoot, safeName);
  let index = 1;
  while (existsSync(target)) {
    target = join(outputRoot, `${stem}-${index}${ext}`);
    index += 1;
    if (index > 10_000) {
      throw new Error('无法为导出文件分配唯一名称');
    }
  }
  const resolvedTarget = resolve(target);
  if (!isPathWithin(outputRoot, resolvedTarget)) {
    throw new Error('导出目标路径越界');
  }
  mkdirSync(outputRoot, { recursive: true });
  writeFileSync(resolvedTarget, input.content);
  return {
    file: basename(resolvedTarget),
    filePath: resolvedTarget,
    bytes: input.content.length,
  };
}

/** 将 prepareDocExport 的 export-failed 结果映射为 HTTP 错误载荷 */
export function mapDocExportFailureToHttp(
  outcome: DocExportFailureOutcome
): DocExportHttpError {
  const mapped = RENDER_ERROR_MAPPING[outcome.code] ?? FALLBACK_MAPPING;
  return {
    status: mapped.status,
    code: mapped.code,
    message: outcome.message,
  };
}

/** issue #2645：统一构造合法的 Content-Disposition（ASCII 回退 + RFC 5987 UTF-8 文件名） */
export function buildContentDispositionHeader(
  fileName: string,
  inline = false
): string {
  const disposition = inline ? 'inline' : 'attachment';
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(fileName)?.[0] ?? '';
  let asciiFallback = fileName
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;\r\n]/g, '_')
    .trim();
  const core = asciiFallback.slice(
    0,
    extension ? asciiFallback.length - extension.length : undefined
  );
  if (!core || /^[_.\-\s]+$/.test(core)) {
    asciiFallback = `export${extension}`;
  }
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
