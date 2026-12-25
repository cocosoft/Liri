/**
 * 压缩摘要模型路由（自 CompactionOrchestrator.ts 拆出，保持 <2000 行门禁）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { getCompactionRuntimePort } from '../compactionRuntimePort';

const logger = getLogger('context:compaction:summaryRoute');

/**
 * 2026-12-06（R1-4）：压缩/摘要模型的**独立路由**判据（纯函数，导出便于单测）。
 *
 * - 未在「模型管理 → 任务分工」配置 `summary` ⇒ 回退本轮主模型（行为不变）；
 * - 已配置但解析为空（UUID 未预载等）⇒ 同样回退，避免拿空模型发请求。
 *
 * 动机：真机 `session_mxaxhbevc6e723c708` 的 Tier3 摘要 5 次全部 60s 超时，
 * 因为摘要与主模型同源；独立路由后可为摘要配响应更快的模型。
 */
export interface CompactionSummaryRoutePick {
  model: string;
  source: 'configured' | 'answered' | 'fallback';
}

export function pickCompactionSummaryRoute(params: {
  configured?: string;
  routed: string;
  /** 2026-12-25 answered-route：最近 assistant 消息记录的实际应答模型 */
  answered?: string;
  fallback: string;
}): CompactionSummaryRoutePick {
  if (params.configured) {
    const routed = params.routed.trim();
    if (routed) return { model: routed, source: 'configured' };
    return { model: params.fallback, source: 'fallback' };
  }
  const answered = params.answered?.trim();
  if (answered) return { model: answered, source: 'answered' };
  return { model: params.fallback, source: 'fallback' };
}

export function pickCompactionSummaryModel(params: {
  configured?: string;
  routed: string;
  /** 2026-12-25 answered-route：最近 assistant 消息记录的实际应答模型 */
  answered?: string;
  fallback: string;
}): string {
  return pickCompactionSummaryRoute(params).model;
}

/**
 * 解析压缩摘要模型（DB/任务分工 → 模型名）；失败不阻断压缩。
 * 未配置独立 summary 路由时优先 answered-route，再回退主模型；
 * 返回路由来源与失败原因供摘要信封记录。
 */
export async function resolveCompactionSummaryModel(
  fallbackModel: string,
  answeredModel?: string
): Promise<{
  model: string;
  source: 'configured' | 'answered' | 'fallback';
  reason?: string;
}> {
  try {
    const modelRouter = await getCompactionRuntimePort().getModelRouter();
    const configured = modelRouter.getTasks().summary;
    if (!configured) {
      return pickCompactionSummaryRoute({
        routed: '',
        ...(answeredModel ? { answered: answeredModel } : {}),
        fallback: fallbackModel,
      });
    }
    let routed = '';
    try {
      routed = await modelRouter.resolveAsync('summary');
    } catch (err) {
      logger.warn('compaction:summary_route_resolve_failed', {
        configured,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        model: fallbackModel,
        source: 'fallback',
        reason: 'configured-route-resolve-failed',
      };
    }
    if (!routed || !routed.trim()) {
      logger.warn('compaction:summary_route_empty', {
        configured,
        fallbackModel,
      });
      return {
        model: fallbackModel,
        source: 'fallback',
        reason: 'configured-route-empty',
      };
    }
    return pickCompactionSummaryRoute({
      configured,
      routed,
      fallback: fallbackModel,
    });
  } catch (err) {
    logger.warn('compaction:summary_route_resolve_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      model: fallbackModel,
      source: 'fallback',
      reason: 'configured-route-resolve-failed',
    };
  }
}
