/**
 * 瓶颈感知 API 处理器
 *
 * POST /v1/workspaces/:id/intelligence/bottleneck
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
// C1（2026-09-30 D-113，`workspace` 域 P1）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

/**
 * POST /v1/workspaces/:id/intelligence/bottleneck
 * 分析关键路径瓶颈
 */
export async function handleBottleneckAnalysis(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = JSON.parse(body);
    const { steps } = data;

    if (!steps || !Array.isArray(steps) || steps.length === 0) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: '缺少必要参数：steps（关键路径步骤列表）',
      });
      return;
    }

    const summary = await (
      await getCoreAPI().getWorkspaceOpsPort()
    ).analyzeBottlenecks(steps);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:bottleneck',
      action: 'bottleneck_analysis',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: '瓶颈分析失败',
      });
    }
  }
}
