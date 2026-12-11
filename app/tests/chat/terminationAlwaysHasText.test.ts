/**
 * F3（2026-10-27）：**终止必须有正文**。
 *
 * 来源：Liri 报告 R6 / P0-4 —— 实测会话 `session_mvoqs1ho875ea6b95e` 出现
 * 「跑了几千次工具调用、`assistant/text` 长度 0」，以及 4 个 `canceled` 轮次无任何可见文本。
 *
 * 本用例锁定不变量：**正文为空时，任何非 completed 的终止原因都必须给出非空收尾文案**
 * （由 `resolveTerminationOutput` 的统一兜底保证），避免"静默空白"。
 * 负向对照：正常完成且已有正文时**不得**强行追加提示。
 */
import { describe, expect, it } from 'bun:test';

import {
  AWAITING_APPROVAL_NOTICE,
  SYSTEM_ABORTED_SUFFIX,
  USER_ABORTED_SUFFIX,
  buildEmptyReplyFallback,
  buildTaorTerminalNotice,
  hasVisibleAssistantText,
  isEmptyOutputFallbackMessage,
  resolveTerminationOutput,
  suppressDuplicateApprovalNotice,
  type TerminationOutputInput,
} from '../../src/chat/terminationOutput.js';

const base = (
  overrides: Partial<TerminationOutputInput>
): TerminationOutputInput => ({
  reason: 'completed',
  iteration: 1,
  maxIterations: 50,
  isLongTaskSignal: false,
  droppedToolCallsAtStop: 0,
  maxTotalDurationMs: 60_000,
  assistantMessageContent: '',
  ...overrides,
});

describe('2026-12-10：强制收敛与轮次上限的收尾文案分家', () => {
  it('非探索收敛 ⇒ 不念上限、不推 /goal start、保留总结并按当前轮次报数', () => {
    const output = resolveTerminationOutput(
      base({
        reason: 'max_turns',
        iteration: 12,
        maxIterations: 30,
        maxIterationsSummary: '已完成 A；剩余 B',
        isLongTaskSignal: true,
        forcedConvergeReason: 'explore_budget_exhausted',
      })
    );
    expect(output.suffix).not.toContain('最大工具轮次限制');
    expect(output.suffix).not.toContain('/goal start');
    expect(output.suffix).toContain('收敛策略');
    expect(output.suffix).toContain('第 12 轮');
    expect(output.suffix).toContain('已完成 A');
  });

  it('探索疲劳走 error 族 ⇒ 正文由 lastError 透传（不丢总结）', () => {
    const output = resolveTerminationOutput(
      base({
        reason: 'exploration_fatigue',
        iteration: 12,
        maxIterations: 30,
        lastError:
          '已按收敛策略收尾（探索类调用偏多），已自动总结当前进度：\nSUMMARY',
      })
    );
    expect(output.finishReason).toBe('exploration_fatigue');
    expect(output.suffix).toContain('收敛策略');
    expect(output.suffix).toContain('SUMMARY');
  });

  it('负向对照：真·轮次耗尽 ⇒ 保持原文案与编排建议', () => {
    const output = resolveTerminationOutput(
      base({
        reason: 'max_turns',
        iteration: 30,
        maxIterations: 30,
        isLongTaskSignal: true,
      })
    );
    expect(output.suffix).toContain('最大工具轮次限制');
    expect(output.suffix).toContain('/goal start');
  });
});

describe('2026-11-11：连续「等待审批」提示只保留一次', () => {
  const output = {
    suffix: `\n\n${AWAITING_APPROVAL_NOTICE}`,
    finishReason: 'awaiting_approval',
  };

  it('上一条 assistant 已是同一提示（中间无新提问）⇒ 抑制', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: AWAITING_APPROVAL_NOTICE },
      { role: 'assistant', content: '', id: 'current' },
    ];
    expect(
      suppressDuplicateApprovalNotice(output, messages, 'current').suffix
    ).toBe('');
  });

  it('中间有新的 user 消息 ⇒ 照常提示', () => {
    const messages = [
      { role: 'assistant', content: AWAITING_APPROVAL_NOTICE },
      { role: 'user', content: '继续' },
    ];
    expect(
      suppressDuplicateApprovalNotice(output, messages).suffix.length
    ).toBeGreaterThan(0);
  });

  it('非 awaiting_approval ⇒ 原样返回', () => {
    const other = { suffix: 'x', finishReason: 'completed' };
    expect(suppressDuplicateApprovalNotice(other, []).suffix).toBe('x');
  });
});

describe('F3：终止必须有正文', () => {
  it('circuit_breaker 且 lastError 为空、正文为空 ⇒ 仍给兜底文案', () => {
    const out = resolveTerminationOutput(base({ reason: 'circuit_breaker' }));
    expect(out.suffix.trim().length).toBeGreaterThan(0);
    expect(out.finishReason).toBe('circuit_breaker');
  });

  it('max_turns（未真达上限）且正文为空 ⇒ 仍给兜底文案', () => {
    const out = resolveTerminationOutput(
      base({ reason: 'max_turns', iteration: 3, maxIterations: 50 })
    );
    expect(out.suffix.trim().length).toBeGreaterThan(0);
  });

  it('用户中止 / 系统中止 且正文为空 ⇒ 各有明确文案', () => {
    expect(
      resolveTerminationOutput(base({ reason: 'aborted' })).suffix.trim().length
    ).toBeGreaterThan(0);
    expect(
      resolveTerminationOutput(base({ reason: 'system_aborted' })).suffix.trim()
        .length
    ).toBeGreaterThan(0);
  });

  // 2026-11-09：非流式取消收尾复用同一文案（CS01 单一来源）—— switch 与导出常量**逐字相等**，
  // 任一侧单独改动即变红（防两条路径文案漂移）。
  it('中止文案单一来源：switch 逐字复用导出常量', () => {
    expect(resolveTerminationOutput(base({ reason: 'aborted' })).suffix).toBe(
      USER_ABORTED_SUFFIX
    );
    expect(
      resolveTerminationOutput(base({ reason: 'system_aborted' })).suffix
    ).toBe(SYSTEM_ABORTED_SUFFIX);
  });

  it('负向对照：completed 且已有正文 ⇒ 不追加任何提示', () => {
    const out = resolveTerminationOutput(
      base({ reason: 'completed', assistantMessageContent: '已完成分析。' })
    );
    expect(out.suffix).toBe('');
  });
});

describe('2026-12-11：接近轮次上限的读数不得叠加在"已解释为何停下"的收尾上', () => {
  const nearLimit = { consumedTurns: 28, maxTurns: 30, toolCalls: 40 };

  it('收敛收尾已有"收敛策略 + 继续"文案 ⇒ 不再推 /goal start', () => {
    const out = resolveTerminationOutput(
      base({
        reason: 'explore_budget_exhausted',
        iteration: 12,
        maxIterations: 30,
        maxIterationsSummary: 'S',
        forcedConvergeReason: 'explore_budget_exhausted',
        toolBudget: nearLimit,
      })
    );
    expect(out.suffix).toContain('收敛策略');
    expect(out.suffix).not.toContain('接近上限');
    expect(out.suffix).not.toContain('/goal start');
  });

  it('yield 让出 / 用户中止不是"快撞上限"语境 ⇒ 不叠加读数', () => {
    for (const reason of ['yielded', 'aborted'] as const) {
      const out = resolveTerminationOutput(
        base({ reason, toolBudget: nearLimit })
      );
      expect(out.suffix).not.toContain('接近上限');
    }
  });

  it('负向对照：completed 且近上限 ⇒ 仍给可执行读数', () => {
    const out = resolveTerminationOutput(
      base({
        reason: 'completed',
        assistantMessageContent: '已完成。',
        toolBudget: nearLimit,
      })
    );
    expect(out.suffix).toContain('接近上限');
  });
});

/**
 * BUG-A（2026-10-27，真机长程任务）：兜底文案必须**结构化**，供下游判定
 * （实测：兜底文案被当成 PDCA 任务描述，建出无关需求并灌入 89 条无关消息）。
 */
describe('BUG-A：空输出兜底的结构化标记', () => {
  it('无可见正文且走统一兜底 ⇒ emptyOutputFallback=true', () => {
    const out = resolveTerminationOutput(
      base({ reason: 'completed', assistantMessageContent: '' })
    );
    expect(out.emptyOutputFallback).toBe(true);
    expect(out.suffix.trim().length).toBeGreaterThan(0);
    // N-2（2026-11-06）：兜底轮不是"正常完成" —— 结构化终止原因供出口/回放判定
    expect(out.finishReason).toBe('empty_output');
    // N-11（2026-11-06）：兜底文案必须给出"产物还在、可原地继续"的出路
    expect(out.suffix).toContain('继续');
  });

  it('N-2 负向对照：已有专属终止原因（circuit_breaker）⇒ 不让 empty_output 覆盖', () => {
    const out = resolveTerminationOutput(
      base({ reason: 'circuit_breaker', assistantMessageContent: '' })
    );
    expect(out.emptyOutputFallback).toBe(true);
    expect(out.finishReason).toBe('circuit_breaker');
  });

  // N-13（2026-11-06 真机长程任务）：截断续接额度用尽 + 预算被推理耗尽 ⇒ 必须给专门收尾，
  // 不能退回"本次未能生成回复"的通用兜底（用户看不出是预算问题）。
  it('★ N-13：output_budget_exhausted ⇒ 专门文案，且不算 emptyOutputFallback', () => {
    const out = resolveTerminationOutput(
      base({ reason: 'output_budget_exhausted', assistantMessageContent: '' })
    );
    expect(out.finishReason).toBe('output_budget_exhausted');
    expect(out.suffix).toContain('输出预算');
    expect(out.suffix).toContain('继续');
    expect(out.emptyOutputFallback).toBe(false);
  });

  it('负向对照：有正文 / 有可见文本块 ⇒ emptyOutputFallback=false', () => {
    expect(
      resolveTerminationOutput(
        base({ reason: 'completed', assistantMessageContent: '正文' })
      ).emptyOutputFallback
    ).toBe(false);
    expect(
      resolveTerminationOutput(
        base({
          reason: 'completed',
          assistantMessageContent: [{ type: 'text', value: '正文' }],
        })
      ).emptyOutputFallback
    ).toBe(false);
    // 代码块同样是用户可见正文
    expect(
      resolveTerminationOutput(
        base({
          reason: 'completed',
          assistantMessageContent: [{ type: 'code', value: 'const a = 1;' }],
        })
      ).emptyOutputFallback
    ).toBe(false);
  });

  it('BUG-E：空数组 / 只含工具块 / 空白文本块 ⇒ 都算"无可见正文"，必须兜底', () => {
    for (const content of [
      [],
      [{ type: 'tool_call', value: '' }],
      [{ type: 'tool_result', value: '{"ok":true}' }],
      [{ type: 'thinking', value: '想了很久' }],
      [{ type: 'text', value: '   ' }],
      [{ type: 'text' }],
      undefined,
    ]) {
      const out = resolveTerminationOutput(
        base({ reason: 'completed', assistantMessageContent: content })
      );
      expect(out.emptyOutputFallback).toBe(true);
      expect(out.suffix.trim().length).toBeGreaterThan(0);
    }
  });

  it('BUG-E：hasVisibleAssistantText 的边界（text/code 非空才算可见）', () => {
    expect(hasVisibleAssistantText(' x ')).toBe(true);
    expect(hasVisibleAssistantText('  ')).toBe(false);
    expect(hasVisibleAssistantText([])).toBe(false);
    expect(hasVisibleAssistantText([{ type: 'text', value: 'x' }])).toBe(true);
    expect(hasVisibleAssistantText([{ type: 'text', value: ' ' }])).toBe(false);
    expect(
      hasVisibleAssistantText([
        { type: 'tool_call', value: '' },
        { type: 'text', value: '结论' },
      ])
    ).toBe(true);
  });

  it('BUG-E 补口：非 ReAct 路径（TAOR）空答复也走同一兜底', () => {
    // 真机复验实测：TAORLoop finalize 不产出消息 ⇒ 末条 assistant 为空 ⇒ contentLength=0
    for (const content of [
      '',
      [],
      [{ type: 'tool_call', value: '' }],
      undefined,
    ]) {
      const fb = buildEmptyReplyFallback(content);
      expect(fb).not.toBeNull();
      expect(fb?.content.trim().length).toBeGreaterThan(0);
      expect(fb?.metadata.emptyOutputFallback).toBe(true);
    }
  });

  it('BUG-E 第二轮复验：只含 <think> 的正文不算可见（真机实测形态）', () => {
    // 14:01Z 实测末条 assistant = '<think>上次调用漏了参数。现在直接写两个文件。</think>'
    const thinkOnly = '<think>上次调用漏了参数。现在直接写两个文件。</think>';
    expect(hasVisibleAssistantText(thinkOnly)).toBe(false);
    expect(
      buildEmptyReplyFallback(thinkOnly)?.metadata.emptyOutputFallback
    ).toBe(true);
    expect(hasVisibleAssistantText([{ type: 'text', value: thinkOnly }])).toBe(
      false
    );
    // 负向对照：think 之外还有结论 ⇒ 算可见
    expect(
      hasVisibleAssistantText(`<think>推理</think>\n已完成，产物在 game/。`)
    ).toBe(true);
    // 未闭合 think（模型常见残渣）⇒ 也不算可见
    expect(hasVisibleAssistantText('<think>想了一半没有闭合')).toBe(false);
  });

  it('BUG-E 补口负向对照：已有可见正文 ⇒ 返回 null（不得追加文案）', () => {
    expect(
      buildEmptyReplyFallback('已完成，产物在 game/index.html')
    ).toBeNull();
    expect(
      buildEmptyReplyFallback([{ type: 'text', value: '结论' }])
    ).toBeNull();
    expect(
      buildEmptyReplyFallback([{ type: 'code', value: 'const a=1' }])
    ).toBeNull();
  });

  it('标记读取只认 metadata（禁止比对文案 —— CS02）', () => {
    expect(
      isEmptyOutputFallbackMessage({
        metadata: { emptyOutputFallback: true },
      })
    ).toBe(true);
    // 文案里含「未生成回复」但没有标记 ⇒ 不是兜底消息
    expect(
      isEmptyOutputFallbackMessage({
        content: '⚠️ 本次未能生成回复（模型本轮未产出可见内容）',
      })
    ).toBe(false);
    expect(isEmptyOutputFallbackMessage(undefined)).toBe(false);
  });
});

/**
 * 2026-12-11：TAOR / 非流式路径的收敛提示必须覆盖**全部**收敛码。
 *
 * 修复前只有 `exploration_fatigue` 有分支，另两个落 `default` ⇒ 该轮无可见正文时
 * 落到 `buildEmptyReplyFallback`（"本次未能生成回复"），把"主动收敛"说成"没回复"。
 */
describe('2026-12-11：TAOR 收敛提示按原因分家', () => {
  it('三个收敛码都有提示，且各自说明原因', () => {
    expect(buildTaorTerminalNotice('exploration_fatigue')).toContain(
      '探索类调用偏多'
    );
    expect(buildTaorTerminalNotice('explore_budget_exhausted')).toContain(
      '探索调用已达预算上限'
    );
    expect(buildTaorTerminalNotice('read_reexplore')).toContain(
      '反复读取同一资源'
    );
    for (const reason of [
      'exploration_fatigue',
      'explore_budget_exhausted',
      'read_reexplore',
    ]) {
      const text = buildTaorTerminalNotice(reason) ?? '';
      expect(text).toContain('收敛策略');
      expect(text).toContain('继续');
    }
  });
});
