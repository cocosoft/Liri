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
 * 自动回复接入渠道入站 —— 预处理钩子工厂（M2，2026-12-06）。
 *
 * 方案见 `.trae/specs/auto-reply-channel-integration.md` §5（安全、限流与观测）：
 * - 复用 DM 授权（由路由管线在 hook 之前完成）与 messageId 去重；
 * - 本文件只做**自动回复侧**的拒绝判定：自身/bot 过滤、发送者冷却、会话每分钟上限；
 * - 被拒绝时一律返回 `{ handled: false }` ⇒ 路由管线 **fail-open** 继续对话（消息不丢失）；
 * - 规则匹配与回复文本仍由 `AutoReplyEngine.process` 承担（经端口注入）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type {
  PreChatHook,
  PreChatHookContext,
} from '@modules/channels/routing/messageRouterContract';
import { MAX_AUTO_REPLIES_PER_MINUTE, SENDER_COOLDOWN_MS } from './defaults.js';

const logger = getLogger('auto-reply:preChat');

/** 冷却表的清理阈值（超过即清掉已过期项，防长时间运行后无界增长） */
const COOLDOWN_MAP_PRUNE_AT = 1000;

/** 规则执行端口（与 `AutoReplyPort.process` 结构一致；此处只依赖最小投影） */
export type PreChatAutoReplyProcess = (
  message: string,
  channel: string,
  sender: string
) => Promise<{ handled: boolean; response?: string }>;

export interface PreChatAutoReplyOptions {
  /** 规则执行（app 侧注入 `AutoReplyPort.process`） */
  process: PreChatAutoReplyProcess;
  /** 发送者冷却（毫秒；缺省 `SENDER_COOLDOWN_MS`） */
  cooldownMs?: number;
  /** 每分钟回复上限（缺省 `MAX_AUTO_REPLIES_PER_MINUTE`） */
  maxPerMinute?: number;
  /** 时钟（单测注入；缺省 `Date.now`） */
  now?: () => number;
  /** 自身账号 ID（渠道自身/bot 的标识；命中即忽略） */
  selfIds?: readonly string[];
}

/** 固定忽略的发送者（非真人来源） */
const FIXED_IGNORED_SENDERS = new Set(['unknown', 'bot', 'system']);

/**
 * 是否应忽略该发送者（自身 / bot / unknown）。
 *
 * 判定只用**结构化标识**（不读消息内容）：空 ID、固定集合、`selfIds`，
 * 以及常见 bot 命名后缀（`_bot` / `-bot` / `bot`）—— 均为平台侧稳定标识。
 */
export function isIgnoredSender(
  senderId: string,
  selfIds: readonly string[] = []
): boolean {
  const id = (senderId ?? '').trim().toLowerCase();
  if (!id) return true;
  if (FIXED_IGNORED_SENDERS.has(id)) return true;
  if (selfIds.some((s) => (s ?? '').trim().toLowerCase() === id)) return true;
  return /(^|[-_])bot$/.test(id);
}

/**
 * 构造渠道入站预处理钩子。
 *
 * 状态（冷却 / 每分钟计数）驻留在返回的闭包内 ⇒ **同一实例只能有一份**（调用方须缓存）。
 */
export function createPreChatAutoReplyHook(
  options: PreChatAutoReplyOptions
): PreChatHook {
  const {
    process,
    cooldownMs = SENDER_COOLDOWN_MS,
    maxPerMinute = MAX_AUTO_REPLIES_PER_MINUTE,
    now = Date.now,
    selfIds = [],
  } = options;

  /** `channel:sender` → 上次自动回复时刻 */
  const lastReplyAt = new Map<string, number>();
  /** `channel:conversation` → 近一分钟内的自动回复时刻 */
  const replyTimes = new Map<string, number[]>();

  return async (ctx: PreChatHookContext) => {
    // v1 仅 DM（2026-12-06 决策 3）；渠道未标注时按 DM 处理
    if (ctx.metadata?.['isDirectMessage'] === false) {
      return { handled: false };
    }
    if (isIgnoredSender(ctx.senderId, selfIds)) {
      logger.debug('自动回复跳过：自身/bot/unknown 发送者', {
        channel: ctx.channel,
        senderId: ctx.senderId,
      });
      return { handled: false };
    }

    const ts = now();
    const senderKey = `${ctx.channel}:${ctx.senderId}`;
    const last = lastReplyAt.get(senderKey);
    if (last !== undefined && ts - last < cooldownMs) {
      logger.debug('自动回复跳过：发送者冷却中', {
        channel: ctx.channel,
        senderId: ctx.senderId,
        remainingMs: cooldownMs - (ts - last),
      });
      return { handled: false };
    }

    const conversation = ctx.metadata?.['conversationId'];
    const conversationKey = `${ctx.channel}:${String(
      typeof conversation === 'string' && conversation
        ? conversation
        : ctx.senderId
    )}`;
    const window = (replyTimes.get(conversationKey) ?? []).filter(
      (t) => ts - t < 60_000
    );
    if (window.length === 0) {
      replyTimes.delete(conversationKey);
    } else {
      replyTimes.set(conversationKey, window);
    }
    if (window.length >= maxPerMinute) {
      logger.warn('自动回复跳过：会话每分钟上限', {
        channel: ctx.channel,
        senderId: ctx.senderId,
        count: window.length,
        maxPerMinute,
      });
      return { handled: false };
    }

    // 规则执行异常**不在此吞掉**：由路由管线统一 fail-open（D4，单一兜底点）
    const result = await process(ctx.content, ctx.channel, ctx.senderId);
    if (!result.handled || !result.response || !result.response.trim()) {
      return { handled: false };
    }

    // 只有**真正回复**才计入冷却与速率（未命中不占用额度）
    lastReplyAt.set(senderKey, ts);
    window.push(ts);
    replyTimes.set(conversationKey, window);
    if (lastReplyAt.size > COOLDOWN_MAP_PRUNE_AT) {
      for (const [key, at] of lastReplyAt) {
        if (ts - at >= cooldownMs) lastReplyAt.delete(key);
      }
    }

    logger.info('自动回复命中', {
      channel: ctx.channel,
      senderId: ctx.senderId,
      replyLength: result.response.length,
    });
    return { handled: true, response: result.response };
  };
}
