/**
 * DSH 兼容路由（service 层）：为 Workbench 面板提供嵌入式 DSH Web 的会话 URL。
 *
 * GET /v1/dsh-compat/panel —— 默认关闭；启用后按需拉起嵌入 DSH 运行时并返回
 * 带一次性 runtime token 的面板 URL（仅授权调用方/管理面使用）。
 */

import type http from 'http';
import { json } from '../handler-utils';
import { handleError } from '@openliri/infra/error';

export async function dispatchDshCompatRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: unknown
): Promise<boolean> {
  const method = req.method || 'GET';
  if (!url.startsWith('/v1/dsh-compat')) return false;
  if (method === 'GET' && url === '/v1/dsh-compat/panel') {
    const { ensureDshCompatBridge, getDshCompatPanelUrl, isDshCompatEnabled } =
      await import('@modules/runtime/dshCompatRuntime');
    if (!isDshCompatEnabled()) {
      json(res, 200, {
        enabled: false,
        reason:
          'set LIRI_DSH_COMPAT_ENABLED=true to enable the embedded DSH panel',
      });
      return true;
    }
    try {
      await ensureDshCompatBridge();
      const panelUrl = getDshCompatPanelUrl();
      if (!panelUrl) {
        json(res, 503, {
          enabled: true,
          error: { message: 'DSH panel session is not ready' },
        });
        return true;
      }
      json(res, 200, { enabled: true, url: panelUrl });
    } catch (error) {
      void handleError(error, {
        module: 'app:http:dsh-compat-routes',
        action: 'ensureDshCompatBridge',
      });
      json(res, 503, {
        enabled: true,
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return true;
  }
  json(res, 404, { error: { message: 'not found' } });
  return true;
}
