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
 * 自动回复接入渠道入站 —— 预处理钩子（M2 守卫 + M3 统计/事件）。
 *
 * 方案见 `.trae/specs/auto-reply-channel-integration.md`：
 * - §5 安全与限流：复用 DM 授权与 messageId 去重；本文件只做自动回复侧的拒绝判定
 *   （自身/bot 过滤、发送者冷却、会话每分钟上限）；被拒绝 ⇒ `{ handled: false }`
 *   ⇒ 路由管线 **fail-open** 继续对话（消息不丢失）。
 * - §5 观测：命中/跳过按原因计数，并保留**有界**最近事件（隐私：只存 sender 哈希
 *   与回复长度，不存原文/回复正文）。
 */

import { createHash } from 'node:crypto';
import { getLogger } from '@openliri/infra/monitoring';
import type {
  PreChatHook,
  PreChatHookContext,
} from '@modules/channels/routing/messageRouterContract';
import {
  MAX_AUTO_REPLIES_PER_MINUTE,
  MAX_RECENT_EVENTS,
  SENDER_COOLDOWN_MS,
} from './defaults.js';

const logger = getLogger('auto-reply:preChat');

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

/** 跳过原因（事件与计数的唯一词汇） */
export type PreChatSkipReason =
  | 'ignored_sender'
  | 'group'
  | 'cooldown'
  | 'rate_limit'
  | 'no_match'
  | 'error';

/** 最近事件（有界环形缓冲；不含消息原文与回复正文） */
export interface PreChatAutoReplyEvent {
  at: number;
  channel: string;
  /** sender 的 sha256 前 12 位（隐私：不落原始 ID） */
  sender: string;
  outcome: 'handled' | 'skipped';
  reason?: PreChatSkipReason;
  /** handled 时的回复文本长度（不存正文） */
  replyLength?: number;
}

/** 预处理统计（并入 `GET /v1/auto-reply/rules` 的 `stats`） */
export interface PreChatAutoReplyStats {
  skip: Record<PreChatSkipReason, number>;
  recent: PreChatAutoReplyEvent[];
}

/** 带统计读取能力的预处理钩子 */
export type PreChatAutoReplyHook = PreChatHook & {
  getStats(): PreChatAutoReplyStats;
};

/** 固定忽略的发送者（非真人来源） */
const FIXED_IGNORED_SENDERS = new Set(['unknown', 'bot', 'system']);

/** 冷却表的清理阈值（超过即清掉已过期项，防长时间运行后无界增长） */
const COOLDOWN_MAP_PRUNE_AT = 1000;

function emptySkipCounts(): Record<PreChatSkipReason, number> {
  return {
    ignored_sender: 0,
    group: 0,
    cooldown: 0,
    rate_limit: 0,
    no_match: 0,
    error: 0,
  };
}

/** sender 哈希（隐私：事件只落哈希，不落原始 ID） */
function hashSender(senderId: string): string {
  return createHash('sha256').update(senderId).digest('hex').slice(0, 12);
}

/**
 * 是否应忽略该发送者（自身 / bot / unknown）。
 *
 * 判定只用**结构化标识**（不读消息内容）：空 ID、固定集合、`selfIds`，
 * 以及常见 bot 命名后缀（`_bot` / `-bot`）—— 均为平台侧稳定标识。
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
 * 状态（冷却 / 每分钟计数 / 统计 / 最近事件）驻留在返回的闭包内
 * ⇒ **同一实例只能有一份**（生产侧经 `initPreChatAutoReplyHook` 保证）。
 */
export function createPreChatAutoReplyHook(
  options: PreChatAutoReplyOptions
): PreChatAutoReplyHook {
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
  const skipCounts = emptySkipCounts();
  const recent: PreChatAutoReplyEvent[] = [];

  const record = (event: PreChatAutoReplyEvent): void => {
    recent.unshift(event);
    if (recent.length > MAX_RECENT_EVENTS) recent.length = MAX_RECENT_EVENTS;
  };

  /** 记一次跳过并放行到对话链路 */
  const markSkip = (
    reason: PreChatSkipReason,
    ctx: PreChatHookContext,
    at: number
  ): { handled: false } => {
    skipCounts[reason]++;
    record({
      at,
      channel: ctx.channel,
      sender: hashSender(ctx.senderId),
      outcome: 'skipped',
      reason,
    });
    return { handled: false };
  };

  const hook = async (ctx: PreChatHookContext) => {
    const ts = now();

    // v1 仅 DM（2026-12-06 决策 3）；渠道未标注时按 DM 处理
    if (ctx.metadata?.['isDirectMessage'] === false) {
      logger.debug('自动回复跳过：群聊', {
        channel: ctx.channel,
        senderId: ctx.senderId,
      });
      return markSkip('group', ctx, ts);
    }
    if (isIgnoredSender(ctx.senderId, selfIds)) {
      logger.debug('自动回复跳过：自身/bot/unknown 发送者', {
        channel: ctx.channel,
        senderId: ctx.senderId,
      });
      return markSkip('ignored_sender', ctx, ts);
    }

    const senderKey = `${ctx.channel}:${ctx.senderId}`;
    const last = lastReplyAt.get(senderKey);
    if (last !== undefined && ts - last < cooldownMs) {
      logger.debug('自动回复跳过：发送者冷却中', {
        channel: ctx.channel,
        senderId: ctx.senderId,
        remainingMs: cooldownMs - (ts - last),
      });
      return markSkip('cooldown', ctx, ts);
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
      return markSkip('rate_limit', ctx, ts);
    }

    let result: { handled: boolean; response?: string };
    try {
      result = await process(ctx.content, ctx.channel, ctx.senderId);
    } catch (err) {
      // 记录 error 事件后**继续抛**：由路由管线统一 fail-open（D4，单一兜底点）
      skipCounts.error++;
      record({
        at: now(),
        channel: ctx.channel,
        sender: hashSender(ctx.senderId),
        outcome: 'skipped',
        reason: 'error',
      });
      throw err;
    }
    if (!result.handled || !result.response || !result.response.trim()) {
      return markSkip('no_match', ctx, ts);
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

    record({
      at: ts,
      channel: ctx.channel,
      sender: hashSender(ctx.senderId),
      outcome: 'handled',
      replyLength: result.response.length,
    });
    logger.info('自动回复命中', {
      channel: ctx.channel,
      senderId: ctx.senderId,
      replyLength: result.response.length,
    });
    return { handled: true, response: result.response };
  };

  return Object.assign(hook, {
    getStats: (): PreChatAutoReplyStats => ({
      skip: { ...skipCounts },
      recent: recent.map((event) => ({ ...event })),
    }),
  });
}

// ─── 全进程唯一实例（冷却/速率/统计状态驻留其闭包）────────────

let preChatHook: PreChatAutoReplyHook | null = null;
let preChatHookInit: Promise<PreChatAutoReplyHook> | null = null;

/**
 * 初始化（幂等）全进程唯一的预处理钩子。
 * 首次失败会清空缓存 ⇒ 下一条消息可重试（错误由调用方留痕，不阻断入站）。
 */
export function initPreChatAutoReplyHook(
  process: PreChatAutoReplyProcess
): Promise<PreChatAutoReplyHook> {
  if (preChatHook) return Promise.resolve(preChatHook);
  if (!preChatHookInit) {
    preChatHookInit = Promise.resolve()
      .then(() => {
        preChatHook = createPreChatAutoReplyHook({ process });
        return preChatHook;
      })
      .catch((err: unknown) => {
        preChatHookInit = null;
        throw err;
      });
  }
  return preChatHookInit;
}

/** 读取全局预处理统计（尚未初始化 ⇒ 零值） */
export function getPreChatAutoReplyStats(): PreChatAutoReplyStats {
  return preChatHook?.getStats() ?? { skip: emptySkipCounts(), recent: [] };
}

/** 合并引擎统计与预处理统计（`GET /v1/auto-reply/rules` 的 `stats` 形状） */
export function mergeAutoReplyStats(
  engineStats: unknown,
  preChat: PreChatAutoReplyStats
): Record<string, unknown> {
  const base =
    engineStats && typeof engineStats === 'object'
      ? (engineStats as Record<string, unknown>)
      : {};
  return { ...base, skip: preChat.skip, recent: preChat.recent };
}
