/**
 * 大 JSON 响应可选 gzip 编码（客户端未声明 Accept-Encoding: gzip 时保持明文，
 * 不影响现有测试与调用方）。用于会话消息等可能达数百 KB 的读响应。
 */
import type http from 'http';
import { gzipSync } from 'zlib';

const GZIP_MIN_BYTES = 4096;

export function sendJsonPayload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  payload: unknown,
  statusCode = 200
): void {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, 'utf8');
  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  if (body.length >= GZIP_MIN_BYTES && acceptEncoding.includes('gzip')) {
    const compressed = gzipSync(body);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(compressed.length),
    });
    res.end(compressed);
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}
