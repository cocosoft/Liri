// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Plan 模式计划产物契约（#1618，2026-12-28）
 *
 * 计划产物持久化在会话 metadata 的 `planArtifact` 字段；提交由 PlanTool
 * `action='submit'` 经注册的审阅处理器完成，批准由用户把会话切到 `do` 模式触发
 * （`SessionTitling.updateSessionMeta` 消费本文件的纯函数，CS01）。
 */

export const PLAN_ARTIFACT_STATUSES = [
  'pending_review',
  'revision_requested',
  'rejected',
  'approved',
] as const;

export type PlanArtifactStatus = (typeof PLAN_ARTIFACT_STATUSES)[number];

/**
 * 决策完备计划必须包含的章节（#1835）。按 Markdown 标题文本匹配（中英同义词），
 * 允许将相关主题合并在同一标题（如「目标与范围」）。
 */
export const PLAN_ARTIFACT_REQUIRED_SECTIONS = [
  { key: 'goal', label: '目标 (Goal)', pattern: /目标|goal|objective/i },
  { key: 'scope', label: '范围 (Scope)', pattern: /范围|scope/i },
  {
    key: 'decisions',
    label: '关键决策与假设 (Decisions & Assumptions)',
    pattern: /决策|假设|decision|assumption/i,
  },
  {
    key: 'interfaces',
    label: '接口或数据变化 (Interfaces/Data Changes)',
    pattern: /接口|数据|interface|data/i,
  },
  {
    key: 'verification',
    label: '测试与验收 (Tests & Acceptance)',
    pattern: /测试|验收|验证|test|acceptance|verification/i,
  },
  { key: 'risks', label: '风险 (Risks)', pattern: /风险|risk/i },
] as const;

export interface PlanArtifactValidationResult {
  ok: boolean;
  missing: string[];
  message: string;
}

/**
 * 校验计划提交 Markdown 是否决策完备（#1835）。
 *
 * 只校验**新提交**内容；历史已落盘产物仍由 `resolvePlanArtifactFromMetadata`
 * 按结构校验（兼容历史有效样本，不追溯章节格式）。
 */
export function validatePlanArtifactMarkdown(
  markdown: string
): PlanArtifactValidationResult {
  const trimmed = markdown.trim();
  if (!trimmed.startsWith('#')) {
    return {
      ok: false,
      missing: [],
      message: 'plan must start with a markdown heading (#) for submit action',
    };
  }
  const headings: string[] = [];
  // issue #2268：跳过 fenced code blocks（``` / ~~~），代码内 # 行不算真实章节标题
  let fenceChar: '`' | '~' | null = null;
  let fenceLength = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const char = marker[0] as '`' | '~';
      if (!fenceChar) {
        fenceChar = char;
        fenceLength = marker.length;
      } else if (
        char === fenceChar &&
        marker.length >= fenceLength &&
        /^\s*(`{3,}|~{3,})\s*$/.test(line)
      ) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m?.[1]) headings.push(m[1]);
  }
  const missing: string[] = [];
  for (const section of PLAN_ARTIFACT_REQUIRED_SECTIONS) {
    if (!headings.some((heading) => section.pattern.test(heading))) {
      missing.push(section.label);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      message:
        'plan is missing required decision-complete sections: ' +
        missing.join(', '),
    };
  }
  return { ok: true, missing: [], message: '' };
}

/** 计划历史修订快照（提交新版本前归档上一版） */
export interface PlanArtifactRevision {
  markdown: string;
  title?: string;
  revision: number;
  status: PlanArtifactStatus;
  submittedAt: number;
  approvedAt?: number;
  feedback?: string;
  feedbackAt?: number;
  rejectionReason?: string;
  rejectedAt?: number;
}

/** 计划产物（决策完备的 Markdown 计划 + 修订轮次 + 审阅状态 + 历史） */
export interface PlanArtifact {
  id: string;
  markdown: string;
  title?: string;
  /** 同一计划产物的提交修订号（首次 1，每次重提 +1） */
  revision: number;
  status: PlanArtifactStatus;
  submittedAt: number;
  approvedAt?: number;
  /** 用户请求修订时的反馈（status=revision_requested 时给出） */
  feedback?: string;
  feedbackAt?: number;
  /** 用户明确拒绝计划的原因（status=rejected 时给出） */
  rejectionReason?: string;
  rejectedAt?: number;
  /** 之前各版本的快照（最多保留 MAX_PLAN_ARTIFACT_HISTORY 条） */
  history?: PlanArtifactRevision[];
}

export const MAX_PLAN_ARTIFACT_HISTORY = 20;

function parseRevisionSnapshot(raw: unknown): PlanArtifactRevision | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (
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
  if (record.feedback !== undefined && typeof record.feedback !== 'string') {
    return undefined;
  }
  if (
    record.feedbackAt !== undefined &&
    (typeof record.feedbackAt !== 'number' ||
      !Number.isFinite(record.feedbackAt))
  ) {
    return undefined;
  }
  if (
    record.rejectionReason !== undefined &&
    typeof record.rejectionReason !== 'string'
  ) {
    return undefined;
  }
  if (
    record.rejectedAt !== undefined &&
    (typeof record.rejectedAt !== 'number' ||
      !Number.isFinite(record.rejectedAt))
  ) {
    return undefined;
  }
  return {
    markdown: record.markdown,
    ...(record.title !== undefined ? { title: record.title } : {}),
    revision: record.revision,
    status: record.status as PlanArtifactStatus,
    submittedAt: record.submittedAt,
    ...(record.approvedAt !== undefined
      ? { approvedAt: record.approvedAt as number }
      : {}),
    ...(record.feedback !== undefined
      ? { feedback: record.feedback as string }
      : {}),
    ...(record.feedbackAt !== undefined
      ? { feedbackAt: record.feedbackAt as number }
      : {}),
    ...(record.rejectionReason !== undefined
      ? { rejectionReason: record.rejectionReason as string }
      : {}),
    ...(record.rejectedAt !== undefined
      ? { rejectedAt: record.rejectedAt as number }
      : {}),
  };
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
  if (record.feedback !== undefined && typeof record.feedback !== 'string') {
    return undefined;
  }
  if (
    record.feedbackAt !== undefined &&
    (typeof record.feedbackAt !== 'number' ||
      !Number.isFinite(record.feedbackAt))
  ) {
    return undefined;
  }
  if (
    record.rejectionReason !== undefined &&
    typeof record.rejectionReason !== 'string'
  ) {
    return undefined;
  }
  if (
    record.rejectedAt !== undefined &&
    (typeof record.rejectedAt !== 'number' ||
      !Number.isFinite(record.rejectedAt))
  ) {
    return undefined;
  }
  let history: PlanArtifactRevision[] | undefined;
  if (record.history !== undefined) {
    if (!Array.isArray(record.history)) return undefined;
    const parsedHistory: PlanArtifactRevision[] = [];
    for (const entry of record.history) {
      const parsed = parseRevisionSnapshot(entry);
      if (!parsed) return undefined;
      parsedHistory.push(parsed);
    }
    history = parsedHistory.slice(-MAX_PLAN_ARTIFACT_HISTORY);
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
    ...(record.feedback !== undefined
      ? { feedback: record.feedback as string }
      : {}),
    ...(record.feedbackAt !== undefined
      ? { feedbackAt: record.feedbackAt as number }
      : {}),
    ...(record.rejectionReason !== undefined
      ? { rejectionReason: record.rejectionReason as string }
      : {}),
    ...(record.rejectedAt !== undefined
      ? { rejectedAt: record.rejectedAt as number }
      : {}),
    ...(history !== undefined ? { history } : {}),
  };
}

/** 构造下一次提交的计划产物：复用 id、revision+1、清除 approvedAt，并把上一版归档进 history */
export function nextPlanArtifactSubmission(
  previous: PlanArtifact | undefined,
  submission: { markdown: string; title?: string },
  now: number = Date.now()
): PlanArtifact {
  const resolvedTitle = submission.title ?? previous?.title;
  const previousSnapshot: PlanArtifactRevision | undefined = previous
    ? {
        markdown: previous.markdown,
        ...(previous.title !== undefined ? { title: previous.title } : {}),
        revision: previous.revision,
        status: previous.status,
        submittedAt: previous.submittedAt,
        ...(previous.approvedAt !== undefined
          ? { approvedAt: previous.approvedAt }
          : {}),
        ...(previous.feedback !== undefined
          ? { feedback: previous.feedback }
          : {}),
        ...(previous.feedbackAt !== undefined
          ? { feedbackAt: previous.feedbackAt }
          : {}),
        ...(previous.rejectionReason !== undefined
          ? { rejectionReason: previous.rejectionReason }
          : {}),
        ...(previous.rejectedAt !== undefined
          ? { rejectedAt: previous.rejectedAt }
          : {}),
      }
    : undefined;
  const history = previous
    ? [...(previous.history ?? []), previousSnapshot!].slice(
        -MAX_PLAN_ARTIFACT_HISTORY
      )
    : undefined;
  return {
    id: previous?.id ?? `plan_${now}`,
    markdown: submission.markdown,
    ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    revision: (previous?.revision ?? 0) + 1,
    status: 'pending_review',
    submittedAt: now,
    ...(history !== undefined && history.length > 0 ? { history } : {}),
  };
}

/**
 * 请求修订计划产物：仅对待审/已请求修订的产物生效；写入反馈并置
 * status='revision_requested'（已批准产物不可被修订反馈覆盖）。
 */
export function requestPlanArtifactRevision(
  metadata: Record<string, unknown>,
  feedback: string,
  now: number = Date.now()
): boolean {
  const trimmed = feedback.trim();
  if (trimmed.length === 0) return false;
  const current = resolvePlanArtifactFromMetadata(metadata);
  if (
    !current ||
    (current.status !== 'pending_review' &&
      current.status !== 'revision_requested')
  ) {
    return false;
  }
  metadata.planArtifact = {
    ...current,
    status: 'revision_requested',
    feedback: trimmed,
    feedbackAt: now,
  } satisfies PlanArtifact;
  return true;
}

/**
 * 明确拒绝计划产物：仅对待审/已请求修订的产物生效；写入拒绝原因并置 rejected。
 * 已批准/已拒绝产物不被覆盖。
 */
export function rejectPlanArtifact(
  metadata: Record<string, unknown>,
  reason?: string,
  now: number = Date.now()
): boolean {
  const current = resolvePlanArtifactFromMetadata(metadata);
  if (
    !current ||
    (current.status !== 'pending_review' &&
      current.status !== 'revision_requested')
  ) {
    return false;
  }
  const trimmed = reason?.trim();
  metadata.planArtifact = {
    ...current,
    status: 'rejected',
    rejectedAt: now,
    ...(trimmed ? { rejectionReason: trimmed } : {}),
  } satisfies PlanArtifact;
  return true;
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
