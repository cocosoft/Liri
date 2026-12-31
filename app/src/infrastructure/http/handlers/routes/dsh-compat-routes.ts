/**
 * DSH 兼容路由（service 层）：为 Workbench 面板提供嵌入式 DSH Web 的会话状态/URL。
 *
 * GET /v1/dsh-compat/panel —— 默认内建懒启动：
 * - 首次请求触发按需启动/自动预置，返回 `{ enabled, state: 'starting' }`，客户端轮询；
 * - 就绪后返回 `{ enabled, state: 'ready', url }`（本地代理 URL，不含 token）；
 * - `?retry=1` 在 error 状态下手动重试；
 * - `LIRI_DSH_COMPAT_ENABLED=false` 时返回 `{ enabled:false, state:'disabled' }`。
 */

import type http from 'http';
import { json } from '../handler-utils';
import { handleError } from '@openliri/infra/error';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';

export async function dispatchDshCompatRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: unknown
): Promise<boolean> {
  const method = req.method || 'GET';
  if (!url.startsWith('/v1/dsh-compat')) return false;
  const parsed = new URL(url, `http://${LOCAL_HTTP_HOST}`);
  if (method === 'GET' && parsed.pathname === '/v1/dsh-compat/panel') {
    try {
      const { getDshCompatPanelStatus, requestDshCompatStart } =
        await import('@modules/runtime/dshCompatRuntime');
      const retry = parsed.searchParams.get('retry') === '1';
      const before = getDshCompatPanelStatus();
      if (!before.enabled) {
        json(res, 200, before);
        return true;
      }
      const status =
        retry || before.state === 'idle'
          ? requestDshCompatStart({ retry })
          : before;
      json(res, 200, status);
      return true;
    } catch (error) {
      void handleError(error, {
        module: 'app:http:dsh-compat-routes',
        action: 'dshCompatPanelStatus',
      });
      json(res, 500, {
        enabled: true,
        state: 'error',
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return true;
    }
  }
  json(res, 404, { error: { message: 'not found' } });
  return true;
}
