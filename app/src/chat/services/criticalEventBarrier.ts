import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
/**
 * P1-9（2026-12-22）：会话状态迁移类关键事件的写入屏障。
 *
 * `appendStreamEvent` 采用 fail-closed 护栏（不变量拒绝 / 过期作用域 / 写盘失败都返回 ok:false）。
 * `turn/start`、`turn/end`、`session/suspension` 是回放与恢复的状态边界，写入失败后若继续执行，
 * 会产生"执行已发生但事件缺失"的静默数据缺口；这些写入必须显式失败而不是被吞掉。
 */
export class CriticalEventWriteError extends AppError {
  override code: 'CRITICAL_EVENT_WRITE_FAILED' =
    'CRITICAL_EVENT_WRITE_FAILED';
  constructor(
    readonly sessionId: string,
    readonly eventType: string,
    readonly reason: string,
    readonly violation?: unknown
  ) {
    super(
      `关键会话事件写入失败: type=${eventType} session=${sessionId} reason=${reason}`,
      ErrorCategory.OPERATION,
      ErrorSeverity.HIGH,
      'CRITICAL_EVENT_WRITE_FAILED'
    );
    this.name = 'CriticalEventWriteError';
  }
}

export interface AppendEventOutcome {
  ok?: boolean;
  reason?: string;
  violation?: unknown;
  tailSeq?: number;
}

/** 仅当事件追加明确返回 ok:false 时抛错（兼容旧测试替身返回空对象/undefined） */
export function assertCriticalEventWritten(
  result: unknown,
  sessionId: string,
  eventType: string
): void {
  if (
    result &&
    typeof result === 'object' &&
    (result as AppendEventOutcome).ok === false
  ) {
    const outcome = result as AppendEventOutcome;
    throw new CriticalEventWriteError(
      sessionId,
      eventType,
      outcome.reason ?? 'unspecified',
      outcome.violation
    );
  }
}
