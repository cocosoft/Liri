/**
 * streamMessageRetryDecision —— 尝试循环的「截断 / 降级 / 收口」判定（S4 片 B，2026-12-12）
 *
 * **来源**：`streamMessageAttempts.runStreamAttempts` 第 ⑥ 段（P2-12 `max_output` 加倍重试 /
 * R2 截断无正文降级重试 / P0-2 续写而非重发）。原段落把「判据 → 状态推进 → 消息改写 →
 * 事件与 chunk 载荷」四件事写在一个函数体里，**动作**与**决策**交错。
 *
 * **拆分口径（与 `decideTruncationStep` 同一哲学）**：
 * - 本模块**纯**：只算「下一步动作 + 下一轮 `retryState` / `apiMessages` + 提示载荷」，
 *   **不写事件、不 `yield`、不控制循环**；
 * - `emitEvent`（落盘）/ `yield status`（前端）/ 日志 / OTel span / `continue` / `break`
 *   全部留在调用方 —— 落盘漏斗与控制流归属不变（`loopPersistFunnel` 棘轮口径不动）。
 *
 * **分支判据仍唯一**：`decideTruncationStep`（S6 已收敛）给出 degrade / give-up / grow / stop，
 * 本模块只把它编排成「下一步计划」，不另起第二套判据（CS01）。
 */

import { STATUS_TYPE } from '@shared/types';
import {
  advanceMaxOutputRetry,
  type MaxOutputRetryConfig,
  type MaxOutputRetryState,
} from '@modules/ai';
import {
  _DEGRADE_CONVERGE_HINT,
  TRUNCATION_DEGRADE_RETRY_NOTICE,
  TRUNCATION_NO_CONTENT_FINAL_NOTICE,
  truncationLargerBudgetNotice,
  buildTruncationContinueMessages,
} from './streamMessageHelpers.js';
import { decideTruncationStep } from './streamMessageTruncationStep.js';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import {
  REQUEST_END_OUTCOME,
  type RequestEndOutcome,
} from '@modules/session/types/eventPayloads';

/** 落盘 + 前端各一份的提示载荷（`give-up` 无 `statusType`，与改动前逐字一致） */
export interface RetryNotice {
  /** `assistant/status` 事件的 `data`（落盘；刷新后回放可见） */
  eventData: Record<string, unknown>;
  /** 前端 status chunk */
  chunk: ChatStreamChunk;
}

/** 判定结果（判别式联合；`kind` 即状态，CS02 非字符串匹配） */
export type RetryPlan =
  /** 无正文 + 未降级过 ⇒ 降级一轮（注入收敛指令 + 更小预算，`continue` 由调用方执行） */
  | {
      kind: 'degrade';
      /** L3（2026-12-12）：结局归因随计划一起给出（调用方不另写 kind→outcome 映射表） */
      outcome: Extract<RequestEndOutcome, 'budget_degraded_retry'>;
      retryState: MaxOutputRetryState;
      apiMessages: Array<Record<string, unknown>>;
      degradeRetryDone: true;
      /** 本轮被思考耗尽的预算（日志） */
      truncatedMaxTokens: number;
      /** 降级后的预算（日志） */
      degradeMaxTokens: number;
      notice: RetryNotice;
    }
  /** 无正文 + 已降级过 ⇒ 终态（不再连环重试） */
  | {
      kind: 'give-up';
      outcome: Extract<RequestEndOutcome, 'give_up'>;
      retryState: MaxOutputRetryState;
      notice: RetryNotice;
    }
  /** 有正文 ⇒ 以更大预算**续写** */
  | {
      kind: 'grow';
      outcome: Extract<RequestEndOutcome, 'truncated_retry'>;
      retryState: MaxOutputRetryState;
      apiMessages: Array<Record<string, unknown>>;
      notice: RetryNotice;
    }
  /**
   * 非截断结束 / 重试已耗尽 ⇒ 收口（无提示）。
   *
   * L3（2026-12-12）：收口**不是**一种结局 —— 正常结束与"截断但预算耗尽"必须可区分
   * （`INV-EC-O2` 如实归因：正文可能不完整时不得标 success）。
   */
  | {
      kind: 'stop';
      outcome: Extract<RequestEndOutcome, 'success' | 'truncated_exhausted'>;
      retryState: MaxOutputRetryState;
    };

/**
 * 由「停止原因 / 是否有正文 / 是否已降级过 / 重试预算」算出下一步计划（**纯函数**）。
 *
 * @param cfg `maxRetries` / `maxOutputLimit`（唯一真源 `MaxOutputRetryHandler` 的默认值口径）
 * @param sessionId 只用于构造 chunk 载荷（事件 `sessionId` 由调用方的 `emitEvent` 绑定）
 */
export function planRetryStep(params: {
  stopReason: string | undefined;
  accumulatedContent: string;
  retryState: MaxOutputRetryState;
  degradeRetryDone: boolean;
  apiMessages: Array<Record<string, unknown>>;
  cfg: Partial<MaxOutputRetryConfig>;
  sessionId: string;
}): RetryPlan {
  const step = decideTruncationStep({
    stopReason: params.stopReason,
    hasContent: params.accumulatedContent.length > 0,
    degradeTried: params.degradeRetryDone,
    currentMaxTokens: params.retryState.currentMaxTokens,
  });

  if (step.kind === 'degrade') {
    // R2：截断无正文 → 降级重试（严格限 1 次，防连环无效重试）。不续写被截断的
    // 思考（无正文可续），而是注入收敛指令 + 更小 maxTokens 重新请求一轮——
    // 小预算迫使模型无法再次以思考占满输出窗口，只能给出简短结论或必要工具调用。
    return {
      kind: 'degrade',
      outcome: REQUEST_END_OUTCOME.budgetDegradedRetry,
      retryState: {
        ...params.retryState,
        currentMaxTokens: step.maxTokens,
        nextMaxTokens: step.maxTokens,
        shouldRetry: true,
      },
      // 收敛指令以 user 消息注入下一轮请求（仅请求上下文，不回写会话消息；
      // 与"有正文续写"追加 assistant/user 消息对的模式一致，最小侵入）
      apiMessages: [
        ...params.apiMessages,
        { role: 'user', content: _DEGRADE_CONVERGE_HINT },
      ],
      degradeRetryDone: true,
      truncatedMaxTokens: params.retryState.currentMaxTokens,
      degradeMaxTokens: step.maxTokens,
      notice: buildNotice(
        TRUNCATION_DEGRADE_RETRY_NOTICE,
        params.sessionId,
        true
      ),
    };
  }

  if (step.kind === 'give-up') {
    return {
      kind: 'give-up',
      outcome: REQUEST_END_OUTCOME.giveUp,
      retryState: { ...params.retryState, shouldRetry: false },
      notice: buildNotice(
        TRUNCATION_NO_CONTENT_FINAL_NOTICE,
        params.sessionId,
        false
      ),
    };
  }

  if (step.kind === 'grow') {
    const nextState = advanceMaxOutputRetry(
      'max_tokens',
      params.retryState,
      params.cfg
    );
    // 重试次数 / 预算已耗尽 ⇒ 与改动前一致：不提示、直接收口（归因如实标"截断耗尽"）
    if (!nextState.shouldRetry) {
      return {
        kind: 'stop',
        outcome: REQUEST_END_OUTCOME.truncatedExhausted,
        retryState: nextState,
      };
    }
    return {
      kind: 'grow',
      outcome: REQUEST_END_OUTCOME.truncatedRetry,
      retryState: nextState,
      // P0-2（2026-08-26）：截断重试改为"续写"而非"从头重发"——
      // ① 不再清空 accumulatedContent（原置空导致前端已显示内容"闪断重来"）；
      // ② 把已生成内容作为 assistant 上下文追加，指示模型从中断处继续，不重复已生成内容。
      // P2-1d-2：消息对构造外移为纯函数（`buildTruncationContinueMessages`）
      apiMessages:
        params.accumulatedContent.length > 0
          ? buildTruncationContinueMessages(
              params.apiMessages,
              params.accumulatedContent
            )
          : params.apiMessages,
      notice: buildNotice(
        truncationLargerBudgetNotice(nextState),
        params.sessionId,
        true
      ),
    };
  }

  return {
    kind: 'stop',
    outcome: REQUEST_END_OUTCOME.success,
    retryState: { ...params.retryState, shouldRetry: false },
  };
}

/**
 * 构造提示载荷。
 *
 * `withStatusType=false`（`give-up` 终态）时**不写** `statusType` —— 遗留口径：终态提示不是
 * "重试类"提示，前端据此区分（CS02：判断走 `statusType`，不靠文案匹配）。
 */
function buildNotice(
  content: string,
  sessionId: string,
  withStatusType: boolean
): RetryNotice {
  const statusFields = withStatusType
    ? ({ statusType: STATUS_TYPE.RETRY } as const)
    : ({} as const);
  return {
    eventData: { ...statusFields, content },
    chunk: {
      type: 'status',
      ...statusFields,
      content,
      sessionId,
    } as ChatStreamChunk,
  };
}
