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
 * 本模块只负责**按事实分家**的文案与结构化归因。2026-12-11 起它也是收敛正文的
 * **唯一来源**：骨架（`ReActLoop`）只产出结构化事实（原因码 / 轮次 / 总结），
 * 不再自写散文（此前两处各写一份，⚠️ 前缀都不一致）。
 */

import type { TerminationReason } from '@modules/query';

/** 收敛原因码 → 用户可读短语（文案 / 状态事件共用一份，防两处漂移） */
const CONVERGE_REASON_PHRASES: Record<string, string> = {
  exploration_fatigue: '探索类调用偏多',
  explore_budget_exhausted: '探索调用已达预算上限',
  // 2026-12-11：重读守卫收敛（同一资源反复读取）——不与"探索疲劳"混为一谈
  read_reexplore: '反复读取同一资源',
};

export function describeConvergeReason(reason: string): string {
  return CONVERGE_REASON_PHRASES[reason] ?? `收敛原因：${reason}`;
}

/** 是否属**收敛原因闭集**（新增收敛码必须同批登记短语，否则这里会自动拒收） */
function isConvergeReason(reason: string): boolean {
  return Object.prototype.hasOwnProperty.call(CONVERGE_REASON_PHRASES, reason);
}

export function buildForcedConvergeNotice(input: {
  /** 收敛原因码（`requestForceConverge(reason)` 传入） */
  reason: string;
  /** 收敛时停止的轮次（`state.iteration`；**不是** maxIterations——路径 A 不再改写它） */
  stoppedAt: number;
  /** `onMaxIterations()` 生成的总结（可能为空） */
  summary?: string;
  /** 同时检测到的循环事实（与收敛并列上报） */
  loopDetected?: { detector: string; message: string } | null;
  /**
   * 复查项 F（2026-12-11）：同轮被"先到先得"压制、但确实命中的其它收敛原因。
   * 只认收敛原因闭集（`CONVERGE_REASON_PHRASES` 的键），其余值不进 `concurrentReasons`。
   */
  supersededReasons?: readonly string[];
}): { suffix: string; concurrentReasons: TerminationReason[] } {
  // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：文案按原因码分家——
  // 预算型收敛与探索疲劳此前共用一句"探索类调用偏多"，也是"说假话"的一种。
  const phrase = describeConvergeReason(input.reason);
  const head = `\n\n已按收敛策略收尾（${phrase}，避免继续空转），本轮在第 ${input.stoppedAt} 轮停止`;
  let suffix = input.summary
    ? `${head}，已自动总结当前进度：\n${input.summary}`
    : `${head}，工具链提前收尾。可直接回复「继续」接着推进。`;
  const concurrentReasons: TerminationReason[] = [];
  if (isConvergeReason(input.reason)) {
    concurrentReasons.push(input.reason as TerminationReason);
  }
  // 复查项 F：被压制的原因同样并列上报（只认闭集，防把任意字符串灌进枚举字段）
  for (const extra of input.supersededReasons ?? []) {
    if (extra === input.reason || !isConvergeReason(extra)) continue;
    if (concurrentReasons.includes(extra as TerminationReason)) continue;
    concurrentReasons.push(extra as TerminationReason);
  }
  if (input.loopDetected) {
    const ld = input.loopDetected;
    suffix += `\n\n（同时检测到工具调用循环 [${ld.detector}] ${ld.message}）`;
    concurrentReasons.push('loop_detected');
  }
  return { suffix, concurrentReasons };
}
