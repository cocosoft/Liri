/**
 * 循环体"落盘直调 = 0"棘轮（S0，2026-12-11）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S0 ——
 * 「循环内只 emit(event)；投影写入器（订阅者）统一消费事件写盘」。
 *
 * 为什么用"扫源码"的棘轮而不是普通单测：本读数要防的是**回归**（有人把直调写回来），
 * 而不是某条分支的行为；与 `tests/agent/pdcaPromptSingleSource.test.ts` 同一手法。
 *
 * 判据（循环体文件里出现任意一条即视为回归）：
 *   - `addAndPersistMessage(`   —— 直调消息落盘
 *   - `updateMessageBlocks(`    —— 直调 blocks 回写
 *   - `persistChatMessage(`     —— 直调底层写行
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = join(import.meta.dir, '../../src');

/** 循环体 / 编排主链文件（S0 影响面 + 同链路的续跑与编排入口） */
const LOOP_BODY_FILES = [
  'chat/ReActToolLoop.ts',
  'chat/toolOrderPersist.ts',
  'chat/toolResultPostProcess.ts',
  'chat/manager/streamFinalize.ts',
  'chat/manager/streamResume.ts',
  'chat/pipeline/StreamPipeline.ts',
  'chat/orchestrator/sendMessageFlow.ts',
  'chat/orchestrator/sendMessagePostFlow.ts',
  'chat/orchestrator/streamMessageFlow.ts',
  'chat/orchestrator/ChatOrchestrator.ts',
];

/** 直调持久化的三处入口（循环体一律不得出现） */
const DIRECT_PERSIST_CALLS = [
  'addAndPersistMessage(',
  'updateMessageBlocks(',
  'persistChatMessage(',
];

/**
 * S0 棘轮覆盖文件：`LOOP_BODY_FILES` + S4（2026-12-11）外移的尝试循环主体
 * （它原属 `streamMessageFlow.ts` 的循环体，不得因搬家而脱离本棘轮）+ S4 外移的工具轮
 * 执行主体（原属 `ReActToolLoop.ts#act()`，同上）+ 推理轮主体（原属 `ReActToolLoop.ts#reason()`，
 * 2026-12-12 自检补口：它承载每轮 assistant 消息更新与投影，是最该被锁的一处）+
 * S4 片 A（2026-12-12）外移的 chunk 泵（原属 `streamMessageAttempts.ts` 的泵体，同上）+
 * S4 片 B（2026-12-12）外移的截断/降级判定（原属同一函数的第 ⑥ 段，同上）。
 */
const NO_DIRECT_PERSIST_FILES = [
  ...LOOP_BODY_FILES,
  'chat/orchestrator/streamMessageAttempts.ts',
  // L3 P3（2026-12-12）：尝试/重试循环下移进 step 原语 ⇒ 同链路的循环体一并被锁
  // （不得因再搬一次家而脱离本棘轮）
  'chat/attempt/stepAttempt.ts',
  'chat/orchestrator/streamMessageChunkPump.ts',
  'chat/orchestrator/streamMessageRetryDecision.ts',
  'chat/toolActRound.ts',
  'chat/toolReasonRound.ts',
];

describe('循环体落盘直调 = 0（S0 棘轮）', () => {
  for (const file of NO_DIRECT_PERSIST_FILES) {
    it(`${file} 不含直调持久化`, () => {
      const content = readFileSync(join(SRC, file), 'utf-8');
      // 逐行判定：注释里提到这些名字（解释为什么不再用）是允许的
      const offenders = content
        .split(/\r?\n/)
        .map((line, index) => ({ text: line.trim(), lineNo: index + 1 }))
        .filter(({ text }) => {
          if (text.startsWith('//') || text.startsWith('*')) return false;
          return DIRECT_PERSIST_CALLS.some((call) => text.includes(call));
        });

      expect(offenders).toEqual([]);
    });
  }

  it('循环体确实经投影事件通道（防止"绕开直调"变成"什么都不落"）', () => {
    // S4（2026-12-11）：正文 blocks 回写随响应收口段外移 `streamMessageResponseCommit`；
    // `streamMessageFlow` 自身只编排（不再投影），尝试循环主体只写事件日志（不投影消息）
    const emitFiles = [
      ...LOOP_BODY_FILES.filter(
        (f) =>
          f !== 'chat/orchestrator/streamMessageFlow.ts' &&
          f !== 'chat/orchestrator/sendMessageFlow.ts'
      ),
      'chat/orchestrator/sendMessagePostFlow.ts',
      'chat/orchestrator/streamMessageResponseCommit.ts',
    ];
    for (const file of emitFiles) {
      const content = readFileSync(join(SRC, file), 'utf-8');
      // 编排/收尾文件由 host 端口 emit；管线/循环文件走 ctx 端口
      expect(
        content.includes('emitMessageProjection(') ||
          content.includes('emitMessageProjection:')
      ).toBe(true);
    }
  });
});
