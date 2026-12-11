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
  'chat/orchestrator/streamMessageFlow.ts',
  'chat/orchestrator/ChatOrchestrator.ts',
];

/** 直调持久化的三处入口（循环体一律不得出现） */
const DIRECT_PERSIST_CALLS = [
  'addAndPersistMessage(',
  'updateMessageBlocks(',
  'persistChatMessage(',
];

describe('循环体落盘直调 = 0（S0 棘轮）', () => {
  for (const file of LOOP_BODY_FILES) {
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
    for (const file of LOOP_BODY_FILES) {
      const content = readFileSync(join(SRC, file), 'utf-8');
      // 编排/收尾文件由 host 端口 emit；管线/循环文件走 ctx 端口
      expect(
        content.includes('emitMessageProjection(') ||
          content.includes('emitMessageProjection:')
      ).toBe(true);
    }
  });
});
