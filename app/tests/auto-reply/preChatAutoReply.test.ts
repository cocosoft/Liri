// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 自动回复预处理钩子（M2，2026-12-06）—— 拒绝路径与冷却/速率单测。
 *
 * 覆盖方案 §5 的四条拒绝路径（仅 DM / 自身/bot / 发送者冷却 / 每分钟上限），
 * 并锁定"未命中不占用冷却"与"空回复视为未命中"两个边界。
 */

import { describe, expect, it } from 'bun:test';
import type { PreChatHookContext } from '@modules/channels/routing/messageRouterContract';
import {
  createPreChatAutoReplyHook,
  isIgnoredSender,
  mergeAutoReplyStats,
} from '../../src/auto-reply/preChatAutoReply';

const ZERO_SKIP = {
  ignored_sender: 0,
  group: 0,
  cooldown: 0,
  rate_limit: 0,
  no_match: 0,
  error: 0,
};

function makeCtx(
  overrides: Partial<PreChatHookContext> = {}
): PreChatHookContext {
  return {
    channel: 'qq',
    senderId: 'user-1',
    content: 'hello',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    metadata: { conversationId: 'dm-1', isDirectMessage: true },
    ...overrides,
  };
}

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('isIgnoredSender（自身/bot/unknown 过滤）', () => {
  it('空 / unknown / bot / system / bot 后缀 ⇒ 忽略', () => {
    for (const id of ['', '  ', 'unknown', 'BOT', 'system', 'helper_bot']) {
      expect(isIgnoredSender(id)).toBe(true);
    }
  });

  it('selfIds 命中（大小写不敏感）⇒ 忽略', () => {
    expect(isIgnoredSender('Liri-Self', ['liri-self'])).toBe(true);
    expect(isIgnoredSender('user-1', ['liri-self'])).toBe(false);
  });

  it('普通用户 ⇒ 不忽略', () => {
    expect(isIgnoredSender('user-1')).toBe(false);
  });
});

describe('createPreChatAutoReplyHook（M2）', () => {
  it('命中 ⇒ handled=true 并返回规则文本', async () => {
    const hook = createPreChatAutoReplyHook({
      process: async () => ({ handled: true, response: '规则回复' }),
    });
    const result = await hook(makeCtx());
    expect(result).toEqual({ handled: true, response: '规则回复' });
  });

  it('未命中不占用冷却：紧接着的命中消息仍可回复', async () => {
    const clock = makeClock();
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => {
        calls++;
        return calls === 1
          ? { handled: false }
          : { handled: true, response: 'ok' };
      },
    });
    expect(await hook(makeCtx())).toEqual({ handled: false });
    expect(await hook(makeCtx())).toEqual({ handled: true, response: 'ok' });
  });

  it('发送者冷却：命中后 3s 内不再回复，且不调用规则引擎', async () => {
    const clock = makeClock();
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => {
        calls++;
        return { handled: true, response: 'ok' };
      },
    });

    expect((await hook(makeCtx())).handled).toBe(true);
    expect((await hook(makeCtx())).handled).toBe(false);
    expect(calls).toBe(1);

    clock.advance(3001);
    expect((await hook(makeCtx())).handled).toBe(true);
    expect(calls).toBe(2);
  });

  it('同一发送者不同渠道互不影响冷却', async () => {
    const clock = makeClock();
    const hook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => ({ handled: true, response: 'ok' }),
    });
    expect((await hook(makeCtx({ channel: 'qq' }))).handled).toBe(true);
    expect((await hook(makeCtx({ channel: 'telegram' }))).handled).toBe(true);
  });

  it('会话每分钟上限：超限后不再回复，但仍放行后续对话', async () => {
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      cooldownMs: 0,
      maxPerMinute: 2,
      process: async () => {
        calls++;
        return { handled: true, response: `r${calls}` };
      },
    });

    expect((await hook(makeCtx())).handled).toBe(true);
    expect((await hook(makeCtx())).handled).toBe(true);
    expect((await hook(makeCtx())).handled).toBe(false);
    expect(calls).toBe(2);
  });

  it('群聊（isDirectMessage=false）⇒ 不调用规则引擎', async () => {
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      process: async () => {
        calls++;
        return { handled: true, response: 'ok' };
      },
    });
    const result = await hook(
      makeCtx({
        metadata: { conversationId: 'group-1', isDirectMessage: false },
      })
    );
    expect(result).toEqual({ handled: false });
    expect(calls).toBe(0);
  });

  it('自身/bot 发送者 ⇒ 不调用规则引擎', async () => {
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      process: async () => {
        calls++;
        return { handled: true, response: 'ok' };
      },
    });
    expect((await hook(makeCtx({ senderId: 'unknown' }))).handled).toBe(false);
    expect((await hook(makeCtx({ senderId: 'assistant_bot' }))).handled).toBe(
      false
    );
    expect(calls).toBe(0);
  });

  it('空回复视为未命中且不占用冷却', async () => {
    const clock = makeClock();
    let calls = 0;
    const hook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => {
        calls++;
        return calls === 1
          ? { handled: true, response: '   ' }
          : { handled: true, response: 'ok' };
      },
    });
    expect(await hook(makeCtx())).toEqual({ handled: false });
    expect(await hook(makeCtx())).toEqual({ handled: true, response: 'ok' });
  });
});

describe('统计与最近事件（M3）', () => {
  it('命中 ⇒ handled 事件；sender 只落 12 位哈希，不含原文与回复正文', async () => {
    const hook = createPreChatAutoReplyHook({
      process: async () => ({ handled: true, response: '规则回复' }),
    });
    await hook(makeCtx({ senderId: 'secret-user-id' }));

    const stats = hook.getStats();
    expect(stats.skip).toEqual(ZERO_SKIP);
    expect(stats.recent).toHaveLength(1);
    expect(stats.recent[0]!.outcome).toBe('handled');
    expect(stats.recent[0]!.replyLength).toBe(4);
    expect(stats.recent[0]!.sender).toHaveLength(12);
    expect(stats.recent[0]!.sender).not.toBe('secret-user-id');
    expect(JSON.stringify(stats.recent)).not.toContain('规则回复');
  });

  it('自身/bot 与群聊 ⇒ 分别计入 ignored_sender / group', async () => {
    const hook = createPreChatAutoReplyHook({
      process: async () => {
        throw new Error('不应调用规则引擎');
      },
    });
    await hook(makeCtx({ senderId: 'unknown' }));
    await hook(makeCtx({ metadata: { isDirectMessage: false } }));

    const stats = hook.getStats();
    expect(stats.skip.ignored_sender).toBe(1);
    expect(stats.skip.group).toBe(1);
    expect(stats.recent.map((e) => e.reason)).toEqual([
      'group',
      'ignored_sender',
    ]);
  });

  it('未命中 / 冷却 / 速率上限 ⇒ 分别计数', async () => {
    const clock = makeClock();
    const missHook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => ({ handled: false }),
    });
    await missHook(makeCtx());
    expect(missHook.getStats().skip.no_match).toBe(1);

    const cooldownHook = createPreChatAutoReplyHook({
      now: clock.now,
      process: async () => ({ handled: true, response: 'ok' }),
    });
    await cooldownHook(makeCtx());
    await cooldownHook(makeCtx());
    expect(cooldownHook.getStats().skip.cooldown).toBe(1);

    const rateHook = createPreChatAutoReplyHook({
      now: clock.now,
      cooldownMs: 0,
      maxPerMinute: 1,
      process: async () => ({ handled: true, response: 'ok' }),
    });
    await rateHook(makeCtx());
    await rateHook(makeCtx());
    expect(rateHook.getStats().skip.rate_limit).toBe(1);
  });

  it('规则异常 ⇒ error 计数 + error 事件，且异常继续向上抛（由路由 fail-open）', async () => {
    const hook = createPreChatAutoReplyHook({
      process: async () => {
        throw new Error('engine down');
      },
    });
    await expect(hook(makeCtx())).rejects.toThrow('engine down');

    const stats = hook.getStats();
    expect(stats.skip.error).toBe(1);
    expect(stats.recent[0]!.reason).toBe('error');
  });

  it('最近事件有界（最多 50 条）', async () => {
    const hook = createPreChatAutoReplyHook({
      cooldownMs: 0,
      maxPerMinute: 1000,
      process: async () => ({ handled: true, response: 'ok' }),
    });
    for (let i = 0; i < 55; i++) await hook(makeCtx());
    expect(hook.getStats().recent).toHaveLength(50);
  });
});

describe('mergeAutoReplyStats（M3）', () => {
  it('保留引擎统计字段并附加 skip / recent', () => {
    const recent = [
      {
        at: 1,
        channel: 'qq',
        sender: 'abcdef123456',
        outcome: 'handled' as const,
      },
    ];
    const merged = mergeAutoReplyStats(
      { totalProcessed: 3, matched: 1 },
      { skip: { ...ZERO_SKIP, no_match: 2 }, recent }
    );
    expect(merged['totalProcessed']).toBe(3);
    expect(merged['matched']).toBe(1);
    expect(merged['skip']).toEqual({ ...ZERO_SKIP, no_match: 2 });
    expect(merged['recent']).toEqual(recent);
  });

  it('引擎统计缺失 ⇒ 仅返回预处理统计', () => {
    const merged = mergeAutoReplyStats(undefined, {
      skip: ZERO_SKIP,
      recent: [],
    });
    expect(merged['skip']).toEqual(ZERO_SKIP);
    expect(merged['recent']).toEqual([]);
  });
});
