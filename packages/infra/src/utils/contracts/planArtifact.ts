// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Plan 模式计划产物契约（#1618，2026-12-28）
 *
 * 计划产物持久化在会话 metadata 的 `planArtifact` 字段；提交由 PlanTool
 * `action='submit'` 经注册的审阅处理器完成，批准由用户把会话切到 `do` 模式触发
 * （`SessionTitling.updateSessionMeta` 消费本文件的纯函数，CS01）。
 */

export const PLAN_ARTIFACT_STATUSES = ['pending_review', 'approved'] as const;

export type PlanArtifactStatus = (typeof PLAN_ARTIFACT_STATUSES)[number];

/** 计划产物（决策完备的 Markdown 计划 + 修订轮次 + 审阅状态） */
export interface PlanArtifact {
  id: string;
  markdown: string;
  title?: string;
  /** 同一计划产物的提交修订号（首次 1，每次重提 +1） */
  revision: number;
  status: PlanArtifactStatus;
  submittedAt: number;
  approvedAt?: number;
}

/** 从会话 metadata 中解析计划产物（非法形状 fail-closed 返回 undefined） */
export function resolvePlanArtifactFromMetadata(
  metadata: unknown
): PlanArtifact | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const raw = (metadata as { planArtifact?: unknown }).planArtifact;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    record.id.trim().length === 0 ||
    typeof record.markdown !== 'string' ||
    typeof record.revision !== 'number' ||
    !Number.isInteger(record.revision) ||
    record.revision < 1 ||
    typeof record.status !== 'string' ||
    !(PLAN_ARTIFACT_STATUSES as readonly string[]).includes(record.status) ||
    typeof record.submittedAt !== 'number' ||
    !Number.isFinite(record.submittedAt)
  ) {
    return undefined;
  }
  if (record.title !== undefined && typeof record.title !== 'string') {
    return undefined;
  }
  if (
    record.approvedAt !== undefined &&
    (typeof record.approvedAt !== 'number' ||
      !Number.isFinite(record.approvedAt))
  ) {
    return undefined;
  }
  return {
    id: record.id,
    markdown: record.markdown,
    ...(record.title !== undefined ? { title: record.title } : {}),
    revision: record.revision,
    status: record.status as PlanArtifactStatus,
    submittedAt: record.submittedAt,
    ...(record.approvedAt !== undefined
      ? { approvedAt: record.approvedAt as number }
      : {}),
  };
}

/** 构造下一次提交的计划产物：复用 id、revision+1、清除 approvedAt */
export function nextPlanArtifactSubmission(
  previous: PlanArtifact | undefined,
  submission: { markdown: string; title?: string },
  now: number = Date.now()
): PlanArtifact {
  const resolvedTitle = submission.title ?? previous?.title;
  return {
    id: previous?.id ?? `plan_${now}`,
    markdown: submission.markdown,
    ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    revision: (previous?.revision ?? 0) + 1,
    status: 'pending_review',
    submittedAt: now,
  };
}

/**
 * 将待审计划产物标记为 approved（幂等：已批准/不存在 ⇒ 不写并返回 false）。
 * 直接修改传入 metadata 对象的 `planArtifact` 键。
 */
export function applyPlanArtifactApproval(
  metadata: Record<string, unknown>,
  approvedAt: number = Date.now()
): boolean {
  const current = resolvePlanArtifactFromMetadata(metadata);
  if (!current || current.status !== 'pending_review') return false;
  metadata.planArtifact = {
    ...current,
    status: 'approved',
    approvedAt,
  } satisfies PlanArtifact;
  return true;
}

/** 计划审阅处理器端口（由 app 组合根注册；避免 tool-task 反向依赖会话实现） */
export interface PlanReviewHandler {
  submitPlan(input: {
    sessionId: string;
    markdown: string;
    title?: string;
  }): Promise<PlanArtifact>;
  getPlanArtifact(sessionId: string): PlanArtifact | undefined;
}

let planReviewHandler: PlanReviewHandler | null = null;

/** 注册/注销计划审阅处理器（测试隔离传 null） */
export function registerPlanReviewHandler(
  handler: PlanReviewHandler | null | undefined
): void {
  planReviewHandler = handler ?? null;
}

/** 取当前注册的计划审阅处理器（未接线 ⇒ undefined，工具 fail-closed） */
export function getPlanReviewHandler(): PlanReviewHandler | undefined {
  return planReviewHandler ?? undefined;
}
