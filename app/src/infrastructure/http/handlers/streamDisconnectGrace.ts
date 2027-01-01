/**
 * streamDisconnectGrace — 客户端断开后的「中止 or 进入后台」判定
 *
 * Phase 0（2027-01-01，并行会话改造）：
 * - 默认（`CLIENT_DISCONNECT_GRACE_MS > 0`）断线/切换会话只解除输出订阅，本轮**进入后台继续**；
 * - **不再因 30s 无 attach 自动中止本轮**（原 onAbort 宽限到期中止逻辑已移除）；
 * - 只有显式停止（`POST /v1/sessions/:id/stop-stream`）或显式关闭断连恢复
 *   （`graceMs <= 0`）才会立即中止；
 * - 后续 Phase 1 将由 `SessionRunRegistry` 承担执行所有权；本模块保留判定函数供回归测试。
 */
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('http:chat');

/** 断开时应当执行的动作 */
export type DisconnectAction =
  /** 已在后台：继续推进生成器，无需任何动作 */
  | { kind: 'continue' }
  /** 按既有语义立即中止本轮（grace=0 显式关闭后台继续） */
  | { kind: 'abort' }
  /** 进入后台继续（Phase 0 无到期自动中止） */
  | { kind: 'detach'; graceMs: number };

/**
 * 连接断开（`res` close / 循环内发现 destroyed）应当如何处理。
 *
 * @param graceMs 宽限期（`CLIENT_DISCONNECT_GRACE_MS`）；`<=0` 关闭该能力
 * @param alreadyDetached 是否已处于后台推进（幂等：重复触发只返回 continue）
 */
export function resolveDisconnectAction(
  graceMs: number,
  alreadyDetached: boolean
): DisconnectAction {
  if (alreadyDetached) return { kind: 'continue' };
  if (graceMs <= 0) return { kind: 'abort' };
  return { kind: 'detach', graceMs };
}

/** 断开来源（仅用于日志定位：`close` 事件 / 循环内发现 destroyed） */
export type DisconnectReason = 'close' | 'loop';

export interface GracefulDetachOptions {
  /** 宽限期（`CLIENT_DISCONNECT_GRACE_MS`）；`<=0` 关闭后台继续能力 */
  graceMs: number;
  sessionId: string;
  /** 进入后台时的清理（如停止 SSE 保活心跳） */
  onDetach?: () => void;
}

export interface GracefulDetachController {
  /** 是否已进入"只写 attach hub、不写 res"的后台态 */
  isDetached(): boolean;
  /**
   * 尝试进入后台继续；返回 `true` = 调用方**不得**中止本轮
   * （已 detach / 本轮已收尾）。
   */
  tryDetach(reason: DisconnectReason): boolean;
  /** 本轮已收尾：此后的 `tryDetach` 一律视为"无需处理" */
  finish(): void;
}

/**
 * 断开后的「后台继续」控制器（主链路 + 续跑流共用）。
 *
 * Phase 0：进入后台后**不设到期中止**；任务持续执行到显式 stop / 完成 / daemon 关闭。
 */
export function createGracefulDetach(
  opts: GracefulDetachOptions
): GracefulDetachController {
  let detached = false;
  let finished = false;

  return {
    isDetached: () => detached,

    finish(): void {
      finished = true;
    },

    tryDetach(reason: DisconnectReason): boolean {
      // 已收尾：`res.end()` 之后触发的 close 属正常完结
      if (finished) return true;
      const action = resolveDisconnectAction(opts.graceMs, detached);
      if (action.kind === 'abort') return false;
      if (action.kind === 'continue' || detached) return true;

      detached = true;
      opts.onDetach?.();
      logger.info('SSE 客户端断开，进入后台继续（Phase 0：不再自动中止）', {
        sessionId: opts.sessionId,
        graceMs: action.graceMs,
        reason,
      });
      return true;
    },
  };
}
