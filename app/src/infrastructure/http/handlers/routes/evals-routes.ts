/**
 * 消融评测报告路由（只读，P2-1 / #1821 报告面）
 *
 * - `GET /v1/evals/ablation` → 扫描 `dev_docs/evals/` 返回单次消融报告与矩阵概览。
 *   无写路由；管理面只读（`adminWriteRoutes.ADMIN_READ_PATHS` 登记 `/v1/evals`）。
 */
import type http from 'http';
import { handleGetAblationEvalReports } from '../evals-report-handlers';

export async function dispatchEvalRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  const pathname = url.split('?')[0];
  if (method === 'GET' && pathname === '/v1/evals/ablation') {
    await handleGetAblationEvalReports(req, res);
    return true;
  }
  return false;
}
