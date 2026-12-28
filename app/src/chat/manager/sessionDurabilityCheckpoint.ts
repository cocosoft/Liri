/**
 * 会话语义耐久检查点（对齐 DSH session-checkpoint-policy）。
 *
 * append 只是把事件交给写句柄；flush 成功才是 durability barrier。
 * 在模型请求与有外部副作用的顶层工具执行前，必须先把已写入事件 flush 到持久层；
 * 失败必须 fail-closed，禁止继续产生副作用。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('chat:durability');

export type SessionDurabilityBoundary =
  | 'before_model_request'
  | 'before_tool_execution'
  | 'before_next_step';

export class SessionDurabilityError extends AppError {
  override code: 'SESSION_DURABILITY_BARRIER_FAILED' =
    'SESSION_DURABILITY_BARRIER_FAILED';
  constructor(
    readonly sessionId: string,
    readonly boundary: SessionDurabilityBoundary,
    readonly causeReason?: string
  ) {
    super(
      `会话耐久屏障失败: boundary=${boundary} session=${sessionId}${
        causeReason ? ` reason=${causeReason}` : ''
      }`,
      ErrorCategory.OPERATION,
      ErrorSeverity.HIGH,
      'SESSION_DURABILITY_BARRIER_FAILED'
    );
    this.name = 'SessionDurabilityError';
  }
}

export async function ensureSessionDurabilityBarrier(input: {
  sessionId: string;
  boundary: SessionDurabilityBoundary;
  flush: (sessionId: string) => Promise<void>;
  flushStreamBuffer?: (sessionId: string) => Promise<void>;
}): Promise<void> {
  try {
    if (input.flushStreamBuffer) {
      await input.flushStreamBuffer(input.sessionId);
    }
    await input.flush(input.sessionId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warning('会话耐久屏障失败，阻断后续副作用', {
      sessionId: input.sessionId,
      boundary: input.boundary,
      reason,
    });
    throw new SessionDurabilityError(input.sessionId, input.boundary, reason);
  }
}
