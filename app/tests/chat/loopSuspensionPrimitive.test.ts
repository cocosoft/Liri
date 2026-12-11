/**
 * 循环体「挂起等待原语」单一化棘轮（S2，2026-12-11）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §3 S2 ——
 * 「提问 / 决策门控的挂起等待不得在循环体内手写转发；落盘 + 下发 + 心跳等待**只有一个实现**」。
 *
 * 为什么扫源码而不是普通单测：本读数防的是**回归**（有人把第二份挂起实现写回循环体），
 * 不是某条分支的行为；与 `tests/chat/loopPersistFunnel.test.ts` 同一手法。
 *
 * 判据：
 *   - `chat/ReActToolLoop.ts` + `chat/toolActRound.ts`（S4 外移的工具轮执行主体）
 *     内 `while (` = 0（轮次推进由 `ReActLoop` 骨架承担，挂起等待由 `suspendForQuestion` 承担
 *     ⇒ 循环体不再需要手写循环）
 *   - 同上两文件内 `type: 'question'` = 0（提问事件的唯一产出点是原语）
 *   - 同上两文件内 `yield* suspendForQuestion(` = 2（决策门控 + 交互提问）
 *   - `chat/agentInteraction.ts` 内确实有「落盘 → yield question → 心跳等待」这一份实现
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = join(import.meta.dir, '../../src');

/** 去掉整行注释（注释里解释"为什么不再用"是允许的） */
function codeLines(file: string): string[] {
  return readFileSync(join(SRC, file), 'utf-8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((text) => !text.startsWith('//') && !text.startsWith('*'));
}

function countOccurrences(lines: string[], needle: string): number {
  return lines.filter((text) => text.includes(needle)).length;
}

describe('循环体挂起原语单一化（S2 棘轮）', () => {
  // S4（2026-12-11）：`act()` 整段外移 ⇒ 判据覆盖"循环体 + 工具轮执行主体"两文件，
  // 否则挂起点搬家后棘轮会因"扫不到"而假绿（AR-3）。
  const loop = [
    ...codeLines('chat/ReActToolLoop.ts'),
    ...codeLines('chat/toolActRound.ts'),
  ];

  it('ReActToolLoop（含工具轮执行主体）不含手写 while 循环', () => {
    expect(countOccurrences(loop, 'while (')).toBe(0);
  });

  it('ReActToolLoop 不再直接产出 question 事件（唯一产出点是原语）', () => {
    expect(countOccurrences(loop, "type: 'question'")).toBe(0);
  });

  it('两处挂起点（决策门控 / 交互提问）都委托同一原语', () => {
    expect(countOccurrences(loop, 'yield* suspendForQuestion(')).toBe(2);
  });

  it('原语本身 = 落盘 + 下发 + 心跳等待（缺一即"静默挂起"）', () => {
    const interaction = codeLines('chat/agentInteraction.ts').join('\n');
    expect(interaction).toContain('export async function* suspendForQuestion');
    expect(interaction).toContain('deps.persistQuestion');
    expect(interaction).toContain("yield { type: 'question', questionData }");
    expect(interaction).toContain('awaitAnswersWithHeartbeat(');
  });
});
