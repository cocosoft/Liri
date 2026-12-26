/**
 * Phase 0.6：旧 `/v1/workspaces/*` 路由的废弃标记。
 *
 * 迁移期仍保留兼容响应，但统一附加 Deprecation / Link 响应头，
 * 提示后继 API 为 `/v1/projects`（最终下线旧链路）。
 */
import type http from 'http';

export function markLegacyWorkspacesDeprecation(
  res: http.ServerResponse,
  url: string
): void {
  if (!url.startsWith('/v1/workspaces')) return;
  res.setHeader('Deprecation', 'true');
  res.setHeader('Link', '</v1/projects>; rel="successor-version"');
}
