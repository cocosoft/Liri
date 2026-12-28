/**
 * Office/文档 HTTP 共享 body 与 multipart 解析辅助（P2 切片 56 / issue #1811 自 officeHandlers.ts 抽出）
 */
import type http from 'http';
import { getLogger } from '@openliri/kernel/loggerFacade.js';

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
