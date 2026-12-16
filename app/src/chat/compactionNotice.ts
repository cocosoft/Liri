// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S4/B2（2026-11-30，INV-EC-B2）：压缩连续 no_effect 的**用户可见告知**（事件写入）。
 *
 * 为什么独立成模块：`ReActToolLoop.ts` 受 R04-001（单文件 ≤2000 行）硬限、**禁止净增**；
 * 判定（何时告知）在 `agentPreReasoning`，写入（事件 + 状态块）收在此处，
 * 主循环只留一行依赖装配。
 *
 * 两条事件：
 * - `context/compaction{phase:'failed', reason:'no_effect'}`：结构化事实（可对账）；
 * - `assistant/status`（statusType='truncated'）：派生为对话内状态块（用户可见）。
 * 写失败不阻断推理（CS03），仅告警。
 */
import { STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events.js';

const logger = getLogger('chat:compactionNotice');

/** 一次「压缩无效」告知的入参（与 `notifyCompactionIneffective` 同形） */
export interface CompactionIneffectiveInfo {
  consecutiveNoEffect: number;
  ratio: number;
  message: string;
}

/** 事件写入面（宿主 `appendStreamEvent` 的窄形状） */
export type AppendStreamEvent = (
  sessionId: string,
  event: LiriEvent
) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;

/**
 * 写入「压缩连续无效」告知事件。
 *
 * @param append 宿主事件写入（缺失 ⇒ 不写，调用方已记 warn）
 */
export function recordCompactionIneffective(
  append: AppendStreamEvent | undefined,
  sessionId: string,
  info: CompactionIneffectiveInfo
): void {
  if (!append) return;
  const envelope = {
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId,
  } as const;
  void append(sessionId, {
    ...envelope,
    type: 'context/compaction',
    data: {
      phase: 'failed',
      reason: 'no_effect',
      message: info.message,
      noEffectCount: info.consecutiveNoEffect,
    },
  }).catch(() => {
    // @ignore-catch — 告知事件写失败不阻断推理（熔断/退避行为不变）
    logger.warn('compactionNotice:append_failed', {
      sessionId,
      consecutiveNoEffect: info.consecutiveNoEffect,
      ratio: Number(info.ratio.toFixed(3)),
    });
  });
  void append(sessionId, {
    ...envelope,
    type: 'assistant/status',
    data: { content: info.message, statusType: STATUS_TYPE.TRUNCATED },
  }).catch(() => {
    // @ignore-catch — 可见状态块写失败不影响主链（同上）
  });
}
