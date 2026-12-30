/**
 * 工作流运行历史只读 API（Phase 1 Task 1-4，2026-12-26）
 *
 * `GET /v1/workflows/runs?workflow=&status=&limit=&offset=`
 *
 * **数据源唯一**：现有会话事件日志中的 `assistant/workflow_run_start` /
 * `assistant/workflow_run_end` / `assistant/workflow_step_start` /
 * `assistant/workflow_step_end`（不新建第二事件源，不落库副本）；按会话逐个读取
 * 后纯函数派生（含步骤明细与根因候选）、过滤、排序、分页。
 */
import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { deriveWorkflowRuns } from '@openliri/service/runtime/api/workflowRuns';
import type { WorkflowRunSummary } from '@openliri/service/runtime/api/workflowRuns';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';

const logger = getLogger('http:workflowRuns');

export interface WorkflowRunsQuery {
  workflow?: string;
  status?: 'completed' | 'cancelled' | 'error' | 'running';
  limit: number;
  offset: number;
}

function parseQuery(req: http.IncomingMessage): WorkflowRunsQuery {
  const url = new URL(req.url ?? '/', LOCAL_REQUEST_BASE_URL);
  const rawLimit = Number(url.searchParams.get('limit') ?? '20');
  const rawOffset = Number(url.searchParams.get('offset') ?? '0');
  const statusRaw = url.searchParams.get('status') ?? undefined;
  const status =
    statusRaw === 'completed' ||
    statusRaw === 'cancelled' ||
    statusRaw === 'error' ||
    statusRaw === 'running'
      ? statusRaw
      : undefined;
  return {
    workflow: url.searchParams.get('workflow') ?? undefined,
    ...(status ? { status } : {}),
    limit: Number.isFinite(rawLimit)
      ? Math.min(100, Math.max(1, Math.floor(rawLimit)))
      : 20,
    offset: Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0,
  };
}

/** 最多扫描的会话数（按最近更新倒序），避免历史极长时全量扫描 */
const MAX_SCANNED_SESSIONS = 50;

export async function handleListWorkflowRuns(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const query = parseQuery(req);
    const coreAPI = getCoreAPI();
    const sessions = await coreAPI.listSessions();
    const recent = [...sessions]
      .sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      )
      .slice(0, MAX_SCANNED_SESSIONS);

    const allRuns: WorkflowRunSummary[] = [];
    for (const session of recent) {
      try {
        const { events } = await coreAPI.getSessionEvents(session.id, {
          // #1901：长会话取尾部窗口，避免只返回最早事件导致最新 run 被截断
          recent: true,
          types: [
            'assistant/workflow_run_start',
            'assistant/workflow_run_end',
            'assistant/workflow_step_start',
            'assistant/workflow_step_end',
          ],
          limit: 2000,
        });
        allRuns.push(...deriveWorkflowRuns(session.id, events));
      } catch (error) {
        logger.warn('读取会话工作流事件失败（跳过该会话）', {
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const filtered = allRuns
      .filter((run) => !query.workflow || run.workflow === query.workflow)
      .filter((run) => !query.status || run.stopReason === query.status)
      .sort((a, b) => b.startedAt - a.startedAt);

    const page = filtered.slice(query.offset, query.offset + query.limit);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        runs: page,
        total: filtered.length,
        limit: query.limit,
        offset: query.offset,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'list_workflow_runs',
    });
    if (!res.headersSent) {
      sendApiError(res, {
        status: 500,
        code: 'internal_error',
        message: 'Failed to list workflow runs',
      });
    }
  }
}
