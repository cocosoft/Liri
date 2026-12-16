// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 多轮对话驱动（X2，2026-12-17）单测
 *
 * 只测**驱动逻辑**（轮次上限、结束条件、transcript 组装、异常上抛），
 * 注入假 `send` 作为传输 —— 不涉及真实模型（本仓不在此用 mock 冒充模型结果）。
 */

import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_MAX_TURNS,
  MAX_TURNS_CAP,
  runConversation,
  truncateTranscript,
} from '@modules/evals/conversation';

describe('runConversation（X2）', () => {
  it('未注入模拟器 ⇒ 只发首轮（等价单轮，transcript 两条）', async () => {
    const sent: string[] = [];
    const result = await runConversation({
      firstPrompt: '帮我查订单',
      send: async (message) => {
        sent.push(message);
        return { text: '好的' };
      },
    });
    expect(sent).toEqual(['帮我查订单']);
    expect(result.turns).toBe(1);
    expect(result.lastReply).toBe('好的');
    expect(result.transcript).toEqual([
      { role: 'user', content: '帮我查订单' },
      { role: 'assistant', content: '好的' },
    ]);
  });

  it('模拟器连续给出追问 ⇒ 按序发送；done/undefined ⇒ 结束', async () => {
    const sent: string[] = [];
    const replies: string[] = [];
    const result = await runConversation({
      firstPrompt: '我要退货',
      nextUserMessage: async ({ turn, reply, transcript }) => {
        replies.push(`${turn}:${reply}:${transcript.length}`);
        return turn === 1 ? '订单号是 42' : undefined;
      },
      send: async (message) => {
        sent.push(message);
        return { text: `回复${sent.length}` };
      },
    });
    expect(sent).toEqual(['我要退货', '订单号是 42']);
    expect(result.turns).toBe(2);
    expect(result.lastReply).toBe('回复2');
    // 每次追问都能看到"已完成轮次 + 上一轮回复 + 当时的完整对话"
    expect(replies).toEqual(['1:回复1:2', '2:回复2:4']);
    expect(result.transcript.map((t) => t.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
  });

  it('模拟器返回空白 ⇒ 视为结束（不发出空消息）', async () => {
    const sent: string[] = [];
    const result = await runConversation({
      firstPrompt: 'a',
      nextUserMessage: async () => '   ',
      send: async (message) => {
        sent.push(message);
        return { text: 'b' };
      },
    });
    expect(sent).toEqual(['a']);
    expect(result.turns).toBe(1);
  });

  it('轮次上限：缺省 4、显式值生效、超过上限夹到 8', async () => {
    const run = async (maxTurns?: number): Promise<number> =>
      (
        await runConversation({
          firstPrompt: 'go',
          nextUserMessage: async () => 'continue',
          ...(maxTurns === undefined ? {} : { maxTurns }),
          send: async () => ({ text: 'ok' }),
        })
      ).turns;

    expect(DEFAULT_MAX_TURNS).toBe(4);
    expect(await run()).toBe(4);
    expect(await run(2)).toBe(2);
    expect(await run(99)).toBe(MAX_TURNS_CAP);
    expect(await run(0)).toBe(1); // 下限夹到 1（至少问一次）
  });

  it('传输或模拟器抛错 ⇒ 向上抛（由 runner 归为基建失败，不吞）', async () => {
    await expect(
      runConversation({
        firstPrompt: 'x',
        send: async () => {
          throw new Error('端点不可达');
        },
      })
    ).rejects.toThrow('端点不可达');

    await expect(
      runConversation({
        firstPrompt: 'x',
        nextUserMessage: async () => {
          throw new Error('模拟器模型失败');
        },
        send: async () => ({ text: 'ok' }),
      })
    ).rejects.toThrow('模拟器模型失败');
  });

  it('truncateTranscript：逐轮截断并标注原长度（多轮证据可离线复盘且不失控）', () => {
    const long = 'x'.repeat(12);
    const truncated = truncateTranscript(
      [
        { role: 'user', content: '短' },
        { role: 'assistant', content: long },
      ],
      5
    );
    expect(truncated[0]).toEqual({ role: 'user', content: '短' });
    expect(truncated[1].content).toBe('xxxxx…（截断，共 12 字）');
    expect(truncated[1].role).toBe('assistant');
  });
});
