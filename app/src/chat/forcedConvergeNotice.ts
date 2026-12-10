// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 强制收敛收尾文案（2026-12-10，真机 `session_mxhlesj1a944eadb81`）
 *
 * 背景：循环守卫（探索疲劳 / 重复读取）通过**改写 `maxIterations` 为当前轮**实现收敛，
 * 收尾因此走 `truncated` / `max_turns`。旧文案把"收敛"报成
 * 「已达到最大工具轮次限制 (23)」并附 `/goal start` 建议 —— 用户读成"PDCA 被中断"，
 * 而括号里的 23 只是被改写后的当前轮次。
 *
 * 本模块只负责**按事实分家**的文案与结构化归因（不改判定链/相位；相位改写会因
 * `lastError` 为空触发空正文护栏，见导出报告「路径 A/B」的取舍）。
 */

import type { TerminationReason } from '@modules/query';

export function buildForcedConvergeNotice(input: {
  /** 收敛原因码（`requestForceConverge(reason)` 传入） */
  reason: string;
  /** 收敛时停止的轮次（`state.iteration`；**不是** maxIterations——路径 A 不再改写它） */
  stoppedAt: number;
  /** `onMaxIterations()` 生成的总结（可能为空） */
  summary?: string;
  /** 同时检测到的循环事实（与收敛并列上报） */
  loopDetected?: { detector: string; message: string } | null;
}): { suffix: string; concurrentReasons: TerminationReason[] } {
  const head =
    '\n\n⚠️ 已按收敛策略收尾（探索类调用偏多，避免继续空转），' +
    `本轮在第 ${input.stoppedAt} 轮停止`;
  let suffix = input.summary
    ? `${head}，已自动总结当前进度：\n${input.summary}`
    : `${head}，工具链提前收尾。可直接回复「继续」接着推进。`;
  const concurrentReasons: TerminationReason[] = [];
  if (input.reason === 'exploration_fatigue') {
    concurrentReasons.push('exploration_fatigue');
  }
  if (input.loopDetected) {
    const ld = input.loopDetected;
    suffix += `\n\n（同时检测到工具调用循环 [${ld.detector}] ${ld.message}）`;
    concurrentReasons.push('loop_detected');
  }
  return { suffix, concurrentReasons };
}
