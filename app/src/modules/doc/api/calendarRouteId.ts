/**
 * 日历路由事件 ID 提取：统一从 URL.pathname 解析，
 * 忽略 query、去尾斜杠、可选剥离固定后缀，避免 req.url 原始切分的污染。
 */
import type http from 'http';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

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
