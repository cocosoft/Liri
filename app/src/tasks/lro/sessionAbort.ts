// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话级 LRO 中止（2026-12-06，会话 `session_mxbt7dyl9a56812e89` 复盘）。
 *
 * 背景：`abortSessionStream` 原先只中止 PlanDrivenLoop（`planAbortRegistry`），
 * 而经典 PDCA 阶段链走的是 `LongRunningTaskOrchestrator`（LRO），不在该注册表里
 * ⇒ 用户取消回合后计划仍继续执行（真机：取消后 4 分 41 秒计划才自行完成）。
 *
 * 语义与 PDL 一致：停会话 = 停其全部任务。`abort()` 会级联中止当前步骤的私有 loop，
 * 并把计划落 `aborted` 终态。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { getAllOrchestrators } from '../LongRunningTaskOrchestrator';

const logger = getLogger('tasks:lro:sessionAbort');

/** 最小会话归属面（测试可注入替身） */
export interface SessionOwnedOrchestrator {
  getSessionId(): string | null;
}

/** 按会话筛选编排器（纯函数，便于单测） */
export function selectSessionOrchestrators<T extends SessionOwnedOrchestrator>(
  orchestrators: readonly T[],
  sessionId: string
): T[] {
  return orchestrators.filter((o) => o.getSessionId() === sessionId);
}

/** 中止某会话下全部活跃 LRO；返回命中的编排器数量（中止为异步，不等待收尾）。 */
export function abortSessionOrchestrators(
  sessionId: string,
  orchestrators: readonly (SessionOwnedOrchestrator & {
    abort(): Promise<void>;
  })[] = getAllOrchestrators()
): number {
  const targets = selectSessionOrchestrators(orchestrators, sessionId);
  for (const orchestrator of targets) {
    void orchestrator.abort().catch((e: unknown) => {
      logger.warn('abortSessionOrchestrators: 中止 LRO 失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    });
  }
  if (targets.length > 0) {
    logger.info('abortSessionOrchestrators: 已中止会话 LRO', {
      sessionId,
      count: targets.length,
    });
  }
  return targets.length;
}
