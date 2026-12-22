// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话执行作用域（P3-1，2026-12-21）
 *
 * 所有异步回调（加载历史、审批对账、流式收尾等）在 await 之后提交前统一校验
 * sessionId + epoch 是否仍是当前会话/当前代次；旧结果直接丢弃，不再逐点散落判断。
 */

export interface ClientSessionScope {
  sessionId: string;
  epoch: number;
}

export interface ClientScopeState {
  /** 可选：root store 当前会话 id */
  sessionId?: string | null;
  /** chat store 消息区（首条消息 session_id 作为当前消息区归属） */
  messages?: ReadonlyArray<{ session_id?: string }>;
}

const sessionEpochs = new Map<string, number>();

export function bumpClientSessionEpoch(sessionId: string): number {
  const next = (sessionEpochs.get(sessionId) ?? 0) + 1;
  sessionEpochs.set(sessionId, next);
  return next;
}

export function getClientSessionEpoch(sessionId: string): number {
  return sessionEpochs.get(sessionId) ?? 0;
}

export function createClientScope(
  sessionId: string,
  epoch: number = getClientSessionEpoch(sessionId)
): ClientSessionScope {
  return { sessionId, epoch };
}

export function isScopeCurrent(
  scope: ClientSessionScope,
  state: ClientScopeState
): boolean {
  const currentSessionId =
    state.sessionId ?? state.messages?.[0]?.session_id ?? null;
  if (currentSessionId !== scope.sessionId) return false;
  return getClientSessionEpoch(scope.sessionId) === scope.epoch;
}

/**
 * 仅在作用域仍为当前会话/代次时执行提交；旧会话异步结果返回 false 并丢弃。
 */
export function guardedCommit(
  scope: ClientSessionScope,
  getState: () => ClientScopeState,
  commit: () => void
): boolean {
  if (!isScopeCurrent(scope, getState())) return false;
  commit();
  return true;
}

/** 仅测试用重置 */
export function __resetClientSessionScopeForTests(): void {
  sessionEpochs.clear();
}
