// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话执行作用域（P1-3，2026-12-21）
 *
 * 每次新执行（新流/续跑/切换/删除重建）推进会话 epoch；异步回调在提交前用
 * `assertScopeCurrent` / `runInSessionScope` 校验自己仍属于当前执行代次，
 * 旧代次提交统一返回 `STALE_EXECUTION_COMMIT` 并计数，禁止静默写入。
 */

import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type { SessionInvariantViolation } from '@openliri/service/session/state/sessionInvariant';

const logger = getLogger('chat:executionScope');

export interface SessionExecutionScope {
  sessionId: string;
  epoch: number;
  turnId: number | string;
  createdAt: number;
}

export interface ScopedStreamAppendResult {
  ok: boolean;
  reason?: string;
  tailSeq: number;
  /** 内核拒绝原因的可读说明（诊断用） */
  message?: string;
  /** `SESSION_INVARIANT_VIOLATION` 时的结构化违规详情（诊断用） */
  violation?: SessionInvariantViolation;
}

export interface ScopedStreamAppendOptions {
  executionScope?: SessionExecutionScope;
  /** 显式新会话信号（供新会话写入路由使用，不用于存量猜测） */
  isNewSession?: boolean;
  [key: string]: unknown;
}

export type ScopedStreamAppend = (
  sessionId: string,
  event: LiriEvent,
  options?: ScopedStreamAppendOptions
) => Promise<ScopedStreamAppendResult>;

/**
 * 为一个流式/续跑执行绑定作用域：自动给每次 append 携带 executionScope，
 * 并在该执行自己写 turn/start（已 advanceSessionEpoch）时刷新到新代次。
 * 旧执行在外部推进 epoch 后的提交由事件追加边界统一拒绝。
 */
export function createScopedStreamAppender(
  append: ScopedStreamAppend,
  initialSessionId?: string,
  onScopeChange?: (scope: SessionExecutionScope) => void
): ScopedStreamAppend {
  let boundSessionId = initialSessionId ?? '';
  let scope: SessionExecutionScope | null = initialSessionId
    ? createExecutionScope(initialSessionId, 'stream')
    : null;
  if (scope) onScopeChange?.(scope);
  return (sessionId, event, options) => {
    if (!scope || boundSessionId !== sessionId) {
      boundSessionId = sessionId;
      scope = createExecutionScope(sessionId, scopeTurnId(event));
      onScopeChange?.(scope);
    } else if (event.type === 'turn/start') {
      scope = createExecutionScope(sessionId, scopeTurnId(event));
      onScopeChange?.(scope);
    }
    return append(sessionId, event, { ...options, executionScope: scope });
  };
}

function scopeTurnId(event: LiriEvent): number | string {
  const data = event.data as { turn?: unknown } | undefined;
  return typeof data?.turn === 'number' ? data.turn : 'stream';
}

export class StaleExecutionScopeError extends AppError {
  readonly scope: SessionExecutionScope;
  readonly currentEpoch: number;

  constructor(scope: SessionExecutionScope, currentEpoch: number) {
    super(
      `execution scope stale: session=${scope.sessionId} epoch=${scope.epoch} current=${currentEpoch}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.MEDIUM,
      'STALE_EXECUTION_COMMIT',
      { scope, currentEpoch }
    );
    this.name = 'StaleExecutionScopeError';
    this.scope = scope;
    this.currentEpoch = currentEpoch;
  }
}

const sessionEpochs = new Map<string, number>();
const MAX_SESSION_EPOCH_ENTRIES = 1024;
/**
 * 当前活动执行的会话级作用域（由流式/续跑入口激活并在结束时释放）。
 * 用于覆盖消息持久化、收尾事件等未显式透传 executionScope 的写入路径。
 */
const activeExecutionScopes = new Map<string, SessionExecutionScope>();
const MAX_ACTIVE_SCOPE_ENTRIES = 1024;
let nextEpochSeed = 0;
let staleExecutionCommits = 0;

/** 写入/触碰 LRU；epoch 值全局单调，淘汰后重建也不会让旧作用域复活 */
function touchSessionEpoch(sessionId: string, epoch: number): number {
  sessionEpochs.delete(sessionId);
  sessionEpochs.set(sessionId, epoch);
  if (epoch > nextEpochSeed) nextEpochSeed = epoch;
  while (sessionEpochs.size > MAX_SESSION_EPOCH_ENTRIES) {
    let evictable: string | undefined;
    for (const key of sessionEpochs.keys()) {
      // P2：不得淘汰仍有活跃执行作用域的会话（否则活跃流写入立刻 STALE）
      if (key !== sessionId && !activeExecutionScopes.has(key)) {
        evictable = key;
        break;
      }
    }
    if (evictable === undefined) break;
    sessionEpochs.delete(evictable);
  }
  return epoch;
}

function ensureSessionEpoch(sessionId: string): number {
  const existing = sessionEpochs.get(sessionId);
  if (existing !== undefined) return touchSessionEpoch(sessionId, existing);
  return touchSessionEpoch(sessionId, nextEpochSeed + 1);
}

/** 捕获当前会话执行代次（首次执行分配全局唯一 epoch） */
export function createExecutionScope(
  sessionId: string,
  turnId: number | string
): SessionExecutionScope {
  return {
    sessionId,
    epoch: ensureSessionEpoch(sessionId),
    turnId,
    createdAt: Date.now(),
  };
}

/** 推进会话执行代次（会话删除/切换/新执行）；返回新 epoch */
export function advanceSessionEpoch(sessionId: string): number {
  const next = ensureSessionEpoch(sessionId) + 1;
  return touchSessionEpoch(sessionId, next);
}

/** 作用域是否仍指向该会话当前执行代次 */
export function isScopeCurrent(scope: SessionExecutionScope): boolean {
  return (sessionEpochs.get(scope.sessionId) ?? 0) === scope.epoch;
}

/** 校验作用域仍为当前代次；否则计数并抛出 STALE_EXECUTION_COMMIT */
export function assertScopeCurrent(scope: SessionExecutionScope): void {
  if (isScopeCurrent(scope)) return;
  staleExecutionCommits += 1;
  throw new StaleExecutionScopeError(
    scope,
    sessionEpochs.get(scope.sessionId) ?? 0
  );
}

/**
 * 在当前执行作用域内运行异步任务：进入前和完成后都校验代次。
 * 旧代次不执行函数体；执行期间代次变化则拒绝提交结果。
 */
export async function runInSessionScope<T>(
  scope: SessionExecutionScope,
  fn: () => Promise<T> | T
): Promise<T> {
  assertScopeCurrent(scope);
  const result = await fn();
  assertScopeCurrent(scope);
  return result;
}

export function getStaleExecutionCommitCount(): number {
  return staleExecutionCommits;
}

/** 激活会话当前执行作用域（供未显式传 scope 的事件写入路径兜底） */
export function activateExecutionScope(scope: SessionExecutionScope): void {
  activeExecutionScopes.delete(scope.sessionId);
  activeExecutionScopes.set(scope.sessionId, scope);
  // P2：活跃作用域由 deactivate（identity 校验）释放；不在激活路径淘汰活跃项，
  // 否则被淘汰会话的收尾写入会丢失兜底 scope / 误判旧代次。仅超阈值留告警。
  if (
    activeExecutionScopes.size > MAX_ACTIVE_SCOPE_ENTRIES &&
    activeExecutionScopes.size % MAX_ACTIVE_SCOPE_ENTRIES === 1
  ) {
    logger.warn('sessionExecutionScope:活跃执行作用域超过上限', {
      count: activeExecutionScopes.size,
    });
  }
}

/** 释放活动作用域（identity 校验，避免旧执行清理误删新执行作用域） */
export function deactivateExecutionScope(scope: SessionExecutionScope): void {
  if (activeExecutionScopes.get(scope.sessionId) === scope) {
    activeExecutionScopes.delete(scope.sessionId);
  }
}

export function getActiveExecutionScope(
  sessionId: string
): SessionExecutionScope | undefined {
  return activeExecutionScopes.get(sessionId);
}

/** 在激活的单次执行作用域内运行回调，正常/异常路径都释放（identity 校验） */
export async function withActiveExecutionScope<T>(
  scope: SessionExecutionScope,
  fn: () => Promise<T> | T
): Promise<T> {
  activateExecutionScope(scope);
  try {
    return await fn();
  } finally {
    deactivateExecutionScope(scope);
  }
}

/** 仅测试用重置 */
export function __resetSessionExecutionScopeForTests(): void {
  sessionEpochs.clear();
  activeExecutionScopes.clear();
  nextEpochSeed = 0;
  staleExecutionCommits = 0;
}
