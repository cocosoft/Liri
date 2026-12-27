/** 2026-12-25（对标 DSH session-auto-resume）：崩溃循环安全自动恢复策略（纯函数） */
export type SessionAutoResumeMode = 'resume' | 'ask' | 'off';

export interface SessionAutoResumeState {
  mode: SessionAutoResumeMode;
  attempts: number;
  lastAttemptAt?: number;
  settled: boolean;
}

export interface SessionAutoResumeDecisionInput {
  mode?: SessionAutoResumeMode;
  consecutiveAttempts?: number;
  lastAttemptAt?: number;
  hasPendingApproval?: boolean;
  settled?: boolean;
  maxAttempts?: number;
  crashWindowMs?: number;
  now?: number;
}

export interface SessionAutoResumeDecision {
  action: 'resume' | 'ask' | 'skip';
  reason:
    | 'allowed'
    | 'settled'
    | 'off'
    | 'ask'
    | 'pending-approval'
    | 'crash-loop';
  nextAttempts: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_CRASH_WINDOW_MS = 60 * 60 * 1000;

export function readAutoResumeState(metadata: unknown): SessionAutoResumeState {
  const record =
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)
      : {};
  const rawMode = record.autoResumeMode;
  const mode: SessionAutoResumeMode =
    rawMode === 'ask' || rawMode === 'off' || rawMode === 'resume'
      ? rawMode
      : 'resume';
  const attempts =
    typeof record.autoResumeAttempts === 'number' &&
    Number.isInteger(record.autoResumeAttempts) &&
    record.autoResumeAttempts >= 0
      ? record.autoResumeAttempts
      : 0;
  const lastAttemptAt =
    typeof record.autoResumeLastAttemptAt === 'number' &&
    Number.isFinite(record.autoResumeLastAttemptAt)
      ? record.autoResumeLastAttemptAt
      : undefined;
  return {
    mode,
    attempts,
    ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
    settled: record.autoResumeSettled === true,
  };
}

export function decideSessionAutoResume(
  input: SessionAutoResumeDecisionInput
): SessionAutoResumeDecision {
  const mode = input.mode ?? 'resume';
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const crashWindowMs = Math.max(
    1,
    input.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS
  );
  const now = input.now ?? Date.now();
  const attempts = Math.max(0, Math.floor(input.consecutiveAttempts ?? 0));
  const effectiveAttempts =
    input.lastAttemptAt !== undefined &&
    now - input.lastAttemptAt > crashWindowMs
      ? 0
      : attempts;
  if (input.settled === true) {
    return {
      action: 'skip',
      reason: 'settled',
      nextAttempts: effectiveAttempts,
    };
  }
  if (mode === 'off') {
    return { action: 'skip', reason: 'off', nextAttempts: effectiveAttempts };
  }
  if (input.hasPendingApproval === true) {
    return {
      action: 'skip',
      reason: 'pending-approval',
      nextAttempts: effectiveAttempts,
    };
  }
  if (mode === 'ask') {
    return { action: 'ask', reason: 'ask', nextAttempts: effectiveAttempts };
  }
  if (effectiveAttempts >= maxAttempts) {
    return {
      action: 'ask',
      reason: 'crash-loop',
      nextAttempts: effectiveAttempts,
    };
  }
  return {
    action: 'resume',
    reason: 'allowed',
    nextAttempts: effectiveAttempts + 1,
  };
}

export interface RecoveryCandidateDecision {
  action: 'resume' | 'ask' | 'skip';
  reason: SessionAutoResumeDecision['reason'];
  pendingApprovals: number;
}

/** 2026-12-26：恢复候选卡片的统一决策（实时待审批优先阻断自动恢复） */
export function summarizeRecoveryCandidateDecision(
  state: SessionAutoResumeState,
  pendingApprovals: number,
  now?: number
): RecoveryCandidateDecision {
  const decision = decideSessionAutoResume({
    mode: state.mode,
    consecutiveAttempts: state.attempts,
    ...(state.lastAttemptAt !== undefined
      ? { lastAttemptAt: state.lastAttemptAt }
      : {}),
    hasPendingApproval: pendingApprovals > 0,
    settled: state.settled,
    ...(now !== undefined ? { now } : {}),
  });
  return {
    action: decision.action,
    reason: decision.reason,
    pendingApprovals: Math.max(0, Math.floor(pendingApprovals)),
  };
}

export function buildAutoResumeAttemptMetadata(
  metadata: unknown,
  attempts: number,
  now: number = Date.now()
): Record<string, unknown> {
  const record =
    metadata && typeof metadata === 'object'
      ? { ...(metadata as Record<string, unknown>) }
      : {};
  return {
    ...record,
    autoResumeAttempts: Math.max(0, Math.floor(attempts)),
    autoResumeLastAttemptAt: now,
  };
}
