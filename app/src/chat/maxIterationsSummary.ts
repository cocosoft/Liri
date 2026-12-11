// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 收尾总结请求（2026-12-11 从 `ReActToolLoop.onMaxIterations()` 外移）
 *
 * 为什么独立：`ReActToolLoop.ts` 触到 R04-001 的 2000 行硬门禁，而本段逻辑
 * （构造"只用文字总结"指令 → 不带 tools 的请求 → 清洗 think 标签）与循环状态机无关。
 * 行为逐字保持不变。
 */

import type { ChatMessage } from '@modules/ai';
import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '@modules/context';
import { StreamingThinkScrubber } from '@openliri/service/streaming';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('chat:maxIterationsSummary');

/** 收尾任务清单（逐字沿用原实现；`≤3 步` 防再次超限） */
const SUMMARY_CHECKLIST =
  '1) 已完成的工作；\n' +
  '2) 未完成的工作；\n' +
  '3) 若要继续，最少需要哪几步（≤3 步，避免再次超限）。';

/**
 * P1-C8（2026-12-11）：**强制收敛**场景的清单——第 3 项不再要求列续跑步骤。
 *
 * 收敛不是轮次耗尽：续跑只需用户回一句「继续」，让模型再列"最少几步"纯属噪音，
 * 还会与收尾文案「可直接回复「继续」接着推进」互相矛盾。
 */
const CONVERGED_SUMMARY_CHECKLIST =
  '1) 已完成的工作；\n' +
  '2) 未完成的工作；\n' +
  '3) 无需列续跑步骤 —— 用户回复「继续」即可接着推进。';

/**
 * 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：收敛**不是**轮次用尽——旧实现无论
 * 哪种收尾都发「工具轮次已用尽」，模型于是自述"我被轮次上限中断"，用户看到的正文与
 * 前端提示互相印证同一个错误。指令按 `forceConvergeReason` 说真话。
 *
 * P1-C8（2026-12-11）：清单同样分家（收敛 ⇒ 不要求列步骤）。
 */
function buildInstruction(forceConvergeReason?: string): string {
  if (forceConvergeReason) {
    return (
      '工具链已按**收敛策略**提前收尾（不是轮次用尽），请只用文字总结（不要调用任何工具）：\n' +
      CONVERGED_SUMMARY_CHECKLIST
    );
  }
  return (
    '工具轮次已用尽，请只用文字总结（不要调用任何工具）：\n' + SUMMARY_CHECKLIST
  );
}

export interface MaxIterationsSummaryInput {
  /**
   * 会话已有消息（只读；总结指令注入**局部数组**，不污染会话上下文）。
   * 循环内消息既有 `ChatMessage` 也有渲染后的宽松记录（`loopState.messages`），
   * 此处按"可展开的只读列表"接收，最终统一按 `ChatMessage[]` 交给客户端。
   */
  messages: ReadonlyArray<ChatMessage | Record<string, unknown>>;
  /** 非空 = 强制收敛（收尾指令据此区分"收敛"与"轮次耗尽"） */
  forceConvergeReason?: string;
  maxIterations: number;
  sessionId: string;
  /** 不带 tools 的总结请求（`tools: undefined` 由调用方关闭） */
  send: (messages: ChatMessage[]) => Promise<{ content?: unknown }>;
}

/**
 * 请求一次"不带 tools 的收尾总结"，返回清洗后的正文（可能为空串）。
 *
 * 失败/超时由调用方捕获（不阻塞收尾，CS03）；本函数不吞异常，便于调用方记 `warn`。
 */
export async function captureMaxIterationsSummary(
  input: MaxIterationsSummaryInput
): Promise<string> {
  // 局部数组注入总结指令，不污染 `loopState.messages`（用户后续对话上下文）
  const summaryMessages = [
    ...input.messages,
    {
      role: 'user',
      content: renderFragment(
        createFragment({
          kind: 'system',
          text: buildInstruction(input.forceConvergeReason),
        })
      ),
      [FRAGMENT_KIND_FIELD]: 'system',
    },
  ] as unknown as ChatMessage[];

  const response = await input.send(summaryMessages);
  let summary = response.content?.toString() ?? '';
  // P0（2026-09-01）：非流式总结响应不经流式 Scrubber，模型会输出
  // <think>/<response>/XML 标签 → 手动清洗后再作为 maxIterationsSummary
  // 附加到 finalize 消息（此前实测 summary 直接带 <think> 泄露给用户）。
  if (summary) {
    const scrubber = new StreamingThinkScrubber();
    summary =
      scrubber.scrub({ content: summary, isComplete: false }).content +
      scrubber.flush();
    summary = summary.trim();
  }
  logger.info('reactToolLoop:max_iterations_summary_generated', {
    sessionId: input.sessionId,
    maxIterations: input.maxIterations,
    forceConvergeReason: input.forceConvergeReason,
    summaryLength: summary.length,
  });
  return summary;
}
