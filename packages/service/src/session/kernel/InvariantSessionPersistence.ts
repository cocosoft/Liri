/**
 * 阶段 P2（2026-12-22）：带会话不变量校验的新内核持久化包装。
 *
 * - 打开写句柄时回放已有事件得到 replay state（已有违规 fail-closed）；
 * - 每次 append 前按下一 seq 构造候选事件并 `validateSessionEvent`，违规返回
 *   `SESSION_INVARIANT_VIOLATION` 且不落盘；
 * - 句柄内 append 串行，避免并发校验读到同一旧 state 产生重复 seq；
 * - 其余端口方法原样委托底层实现。
 */
import type {
  SessionAppendResult,
  SessionEventInput,
  SessionHandle,
  SessionPersistencePort,
  SessionReader,
  SessionSummaryView,
} from '../contracts/sessionPersistenceContract';
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
  SessionNotFoundError,
} from '../contracts/sessionPersistenceContract';
import type { LiriEvent } from '../types/events';
import {
  createInitialSessionReplayState,
  reduceSessionReplayState,
  validateSessionEvent,
  type SessionReplayState,
} from '../state/sessionInvariant';
import { KERNEL_METRIC, kernelMetrics } from './SessionKernelMetrics';

export class InvariantSessionPersistence implements SessionPersistencePort {
  readonly stat?: NonNullable<SessionPersistencePort['stat']>;

  constructor(private readonly delegate: SessionPersistencePort) {
    const statImpl = delegate.stat;
    if (statImpl) {
      this.stat = (sessionId) => statImpl.call(delegate, sessionId);
    }
  }

  withSessionWriteLease<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const impl = this.delegate.withSessionWriteLease;
    if (!impl) {
      return Promise.reject(
        new Error(`session port does not support write lease: ${sessionId}`)
      );
    }
    return impl.call(this.delegate, sessionId, fn) as Promise<T>;
  }

  private async loadReplayState(
    sessionId: string
  ): Promise<SessionReplayState> {
    let reader: SessionReader | null = null;
    try {
      reader = await this.delegate.openReadOnly(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return createInitialSessionReplayState(sessionId);
      }
      throw err;
    }
    const events: LiriEvent[] = [];
    try {
      for await (const event of reader.readAll()) events.push(event);
    } finally {
      await reader.close();
    }
    // 逐事件校验转移合法性，但不把 EOF 的 openTurn/requestOpen 视为违规
    // （崩溃后的未闭合 turn 是合法待恢复状态，不能阻止后续恢复/追加）。
    let state = createInitialSessionReplayState(sessionId);
    for (const event of events) {
      const violation = validateSessionEvent(state, event);
      if (violation) {
        throw new SessionFormatUnsupportedError(
          `existing event log has invariant violation: ${violation.code}`,
          SESSION_FORMAT_ERROR_KIND.invariantViolation
        );
      }
      state = reduceSessionReplayState(state, event);
    }
    return state;
  }

  async openForWrite(
    sessionId: string,
    options?: { create?: boolean }
  ): Promise<SessionHandle> {
    const handle = await this.delegate.openForWrite(sessionId, options);
    let state: SessionReplayState;
    try {
      state = await this.loadReplayState(sessionId);
    } catch (err) {
      await handle.close();
      throw err;
    }

    let tail: Promise<void> = Promise.resolve();
    const wrapped: SessionHandle = {
      sessionId: handle.sessionId,
      generation: handle.generation,
      append: (input: SessionEventInput): Promise<SessionAppendResult> => {
        const task = tail.then(
          () =>
            this.appendChecked(handle, sessionId, state, input).then((r) => {
              if (r.result.ok) state = r.state;
              return r.result;
            }),
          () =>
            this.appendChecked(handle, sessionId, state, input).then((r) => {
              if (r.result.ok) state = r.state;
              return r.result;
            })
        );
        tail = task.then(
          () => undefined,
          () => undefined
        );
        return task;
      },
      flush: () => handle.flush(),
      close: () => handle.close(),
    };
    return wrapped;
  }

  private async appendChecked(
    handle: SessionHandle,
    sessionId: string,
    state: SessionReplayState,
    input: SessionEventInput
  ): Promise<{ result: SessionAppendResult; state: SessionReplayState }> {
    const nextSeq = state.lastSeq + 1;
    const candidate = {
      ...input,
      seq: nextSeq,
      sessionId,
      schemaVersion: input.schemaVersion ?? 1,
    } as unknown as LiriEvent;
    const violation = validateSessionEvent(state, candidate);
    if (violation) {
      kernelMetrics.inc(KERNEL_METRIC.appendRejected);
      return {
        result: {
          ok: false,
          code: 'SESSION_INVARIANT_VIOLATION',
          message: `${violation.code}${
            violation.turn !== undefined ? ` (turn=${violation.turn})` : ''
          }`,
          violation,
        },
        state,
      };
    }
    const result = await handle.append(input);
    if (!result.ok) return { result, state };
    const committed = { ...candidate, seq: result.seq } as LiriEvent;
    return {
      result,
      state: reduceSessionReplayState(state, committed),
    };
  }

  openReadOnly(sessionId: string): Promise<SessionReader> {
    return this.delegate.openReadOnly(sessionId);
  }

  delete(sessionId: string): Promise<void> {
    return this.delegate.delete(sessionId);
  }

  list(): Promise<SessionSummaryView[]> {
    return this.delegate.list();
  }
}
