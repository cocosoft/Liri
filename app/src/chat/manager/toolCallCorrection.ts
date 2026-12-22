/**
 * 工具调用纠偏（2026-11-01 从 `ReActToolLoop` 外移，行为等价）
 *
 * 两条互补的"软纠偏"（都是 `user` 角色 + `system` 片段 ⇒ 比 tool 结果更醒目，模型必然处理）：
 *   ① **同工具同参数**重复调用（P2-3，2026-09-02）：相邻两轮完全一致 ⇒ 要求改用不同参数；
 *   ② **跨轮重读已读文件**（2026-11-01，Bug 4 第三项）：路径在本会话读过 ⇒ 提醒"已读过，
 *      不要重新探路；确需细节用 offset/limit 局部重读"（每路径仅一次）。
 *
 * 外移理由：`ReActToolLoop` 已接近 2000 行上限（R04-001），把纯编排逻辑挪出以便单测。
 */

import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '@modules/context';
import { getLogger } from '@openliri/infra/monitoring';
import {
  buildRereadNotice,
  createReadFileAnchorState,
  markNotified,
  recordReadCalls,
} from '../services/readFileAnchor';
import { ToolCallLedger } from '../toolCallLedger';

const logger = getLogger('chat:toolCallCorrection');
const REPEAT_CALL_CONVERGE_REASON = 'exploration_fatigue' as const;

/** 最小工具调用形状（与 `ToolCallEntry` 结构兼容） */
export interface ToolCallLike {
  id?: string;
  name: string;
  input?: Record<string, unknown>;
}

export interface TurnReadNovelty {
  newReadCallIds: ReadonlySet<string>;
  repeatedReadCallIds: ReadonlySet<string>;
}

/** 宿主依赖（由 `ReActToolLoop` 注入，模块本身不持有循环状态） */
export interface ToolCallCorrectionDeps {
  /** 「工具名+归一化参数」key（宿主实现，保证与历史口径一致） */
  argsKey(input: Record<string, unknown>): string;
  /** 本轮工具轮次（已读台账的轮次口径） */
  getToolTurn(): number;
  /** 会话 id（日志用） */
  getSessionId(): string;
  /** 追加一条软纠偏消息到下一轮的上下文中 */
  pushReminder(text: string): void;
  /** 本轮已注入软纠偏 ⇒ 基类的无进展熔断让路一次 */
  markCorrectionPending(): void;
  /** 重复调用达到收敛阈值 ⇒ 走既有 forceConverge 机制（可选；旧替身不传则仅纠偏） */
  requestForceConverge?(reason: string): void;
}

export class ToolCallCorrection {
  private lastKeys: string[] | null = null;
  private readonly readAnchor = createReadFileAnchorState();
  private readonly ledger = new ToolCallLedger();
  private lastTurnReadNovelty: TurnReadNovelty = {
    newReadCallIds: new Set<string>(),
    repeatedReadCallIds: new Set<string>(),
  };

  constructor(private readonly deps: ToolCallCorrectionDeps) {}

  /** 本轮读取类调用的新旧分类（按 toolCallId），供 TurnProgress 判定真实进展 */
  getLastTurnReadNovelty(): TurnReadNovelty {
    return this.lastTurnReadNovelty;
  }

  /**
   * 每 run 复位（宿主 `resetRunState()` 调用）。
   *
   * `lastKeys` 的口径是"**相邻两轮**"，跨 run 比较毫无意义（上一段末尾 vs 本段首轮）
   * ⇒ 不复位会误注入"你刚刚重复调用了与上一轮完全相同的工具"。
   * 已读台账同理：生产路径每条消息新建实例（`createChatAgentLoop`）本就是空台账，
   * 复用实例若保留上一段的 `notified`，会让本段该给的"已读过"锚定被静默抑制。
   */
  reset(): void {
    this.lastKeys = null;
    this.readAnchor.records = {};
    this.ledger.reset();
    this.lastTurnReadNovelty = {
      newReadCallIds: new Set<string>(),
      repeatedReadCallIds: new Set<string>(),
    };
  }

  /** 每轮工具调用结束后调用一次 */
  evaluate(calls: readonly ToolCallLike[]): void {
    const ledgerOutcomes = calls.map((tc) =>
      this.ledger.record({ name: tc.name, input: tc.input ?? {} })
    );
    const newReadCallIds = new Set<string>();
    const repeatedReadCallIds = new Set<string>();
    calls.forEach((tc, index) => {
      const outcome = ledgerOutcomes[index];
      if (!outcome?.isReadOnly) return;
      const id = tc.id ?? `${index}:${tc.name}`;
      if (outcome.count > 1) repeatedReadCallIds.add(id);
      else newReadCallIds.add(id);
    });
    this.lastTurnReadNovelty = { newReadCallIds, repeatedReadCallIds };
    const shouldConverge = ledgerOutcomes.some(
      (o) => o.decision === 'converge'
    );
    const needsRepeatCorrection = ledgerOutcomes.some(
      (o) => o.decision === 'inject_correction'
    );

    const currentKeys = calls.map(
      (tc) => `${tc.name}:${this.deps.argsKey(tc.input ?? {})}`
    );
    const prevKeys = this.lastKeys;
    this.lastKeys = currentKeys;

    const isExactRepeat =
      !!prevKeys &&
      currentKeys.length > 0 &&
      currentKeys.length === prevKeys.length &&
      currentKeys.every((k, i) => k === prevKeys[i]);

    if (isExactRepeat) {
      this._injectExactRepeat(calls);
      this._applyLedgerActions(calls, shouldConverge, false);
      return;
    }
    // 不是"与上一轮完全一致" ⇒ 仍可能是**跨轮重读同一文件**（参数只差 offset/limit）
    this._injectRereadAnchor(calls);
    this._applyLedgerActions(calls, shouldConverge, needsRepeatCorrection);
  }

  private _applyLedgerActions(
    calls: readonly ToolCallLike[],
    shouldConverge: boolean,
    needsRepeatCorrection: boolean
  ): void {
    if (shouldConverge) {
      const names = [...new Set(calls.map((c) => c.name))].join('、');
      logger.warn('reactToolLoop:repeat_call_converge', {
        sessionId: this.deps.getSessionId(),
        toolNames: names,
        toolTurn: this.deps.getToolTurn(),
        reason: REPEAT_CALL_CONVERGE_REASON,
      });
      this.deps.requestForceConverge?.(REPEAT_CALL_CONVERGE_REASON);
      this.deps.markCorrectionPending();
      return;
    }
    if (needsRepeatCorrection) {
      const names = [...new Set(calls.map((c) => c.name))].join('、');
      this.deps.pushReminder(
        `你在本会话中已多次以相同参数调用工具（${names}）。` +
          `请勿重复调用相同工具与参数，直接基于已有结果分析；` +
          `如确需继续，请更换工具或使用不同参数。`
      );
      logger.warn('reactToolLoop:repeat_call_ledger_correction', {
        sessionId: this.deps.getSessionId(),
        toolNames: names,
        toolTurn: this.deps.getToolTurn(),
      });
      this.deps.markCorrectionPending();
    }
  }

  /** ① 同工具同参数重复调用 */
  private _injectExactRepeat(calls: readonly ToolCallLike[]): void {
    const names = [...new Set(calls.map((c) => c.name))].join('、');
    this.deps.pushReminder(
      `你刚刚重复调用了与上一轮完全相同的工具（${names}，参数相同）。` +
        `该工具的结果已在上文上下文中，请直接基于已有内容分析并作答，` +
        `不要再调用相同的工具与参数，也不要通过微调参数绕过同一结果缺口。` +
        `仅当确实需要查看不同部分时才使用不同参数（例如 file_read 的 offset/limit 分页读取不同行段）。`
    );
    logger.warn('reactToolLoop:repeat_call_correction_injected', {
      sessionId: this.deps.getSessionId(),
      toolNames: names,
      toolTurn: this.deps.getToolTurn(),
    });
    this.deps.markCorrectionPending();
    recordReadCalls(this.readAnchor, calls, this.deps.getToolTurn());
  }

  /** ② 跨轮重读已读文件（每路径仅提示一次） */
  private _injectRereadAnchor(calls: readonly ToolCallLike[]): void {
    const turn = this.deps.getToolTurn();
    const notice = buildRereadNotice(this.readAnchor, calls, turn);
    recordReadCalls(this.readAnchor, calls, turn);
    if (!notice) return;

    markNotified(this.readAnchor, calls);
    this.deps.pushReminder(notice);
    logger.warn('reactToolLoop:reread_anchor_injected', {
      sessionId: this.deps.getSessionId(),
      toolTurn: turn,
    });
    this.deps.markCorrectionPending();
  }
}
