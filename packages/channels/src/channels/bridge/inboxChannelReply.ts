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
 * Inbox → 渠道 下行回传纯函数
 *
 * 当 Inbox 项被回复或过期时，将结果/通知回传给来源渠道。
 * 纯函数，无实例状态，通过 channelRegistry 获取对应通道的 OutboundAdapter。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { withRetry, RetryableError } from '@openliri/infra/utils/withRetry';
import type { InboxItem } from '@shared/types/inbox';
// 仅类型：sqlite 连接在 `_writeDeadLetter` 里**动态** import（不进启动面），类型用擦除式导入
import type { Database } from '@openliri/infra/external';
import { channelRegistry } from '../registry/ChannelRegistry';
import { channelBootstrapper } from '../bootstrap/ChannelBootstrapper';
import { isReplyEnabled } from '../replyEnabled';

const logger = getLogger('channels:inboxReply');

/**
 * P38-b（2026-11-02）：effects 队列的**注入端口**。
 *
 * `channels` 属 service 层，`tasks/effects` 属 app 层 ⇒ 不得反向 import（R00-001）。
 * 由宿主（`bootstrap/pipeline` 的 domain_init）在启动期注入；未注入 ⇒ 不启用迁移（零行为）。
 */
export interface ReplyEffectPort {
  /**
   * 开关开启时：入队（`true` = 已交给队列，调用方不得再直接回传；
   * `false` = 开关关闭或入队失败 ⇒ 回落直接回传）。
   */
  enqueue?: (input: ReplyEffectPayload) => Promise<boolean>;
  /** 开关关闭时：影子写（只写不派发；仅用于对照） */
  shadow?: (input: ReplyShadowPayload) => Promise<void>;
}

/** 回传所需的最小事实（入队 / 影子共用） */
export interface ReplyEffectPayload {
  inboxItemId: string;
  channelId: string;
  channelSessionId?: string;
  conversationId?: string;
  reply?: string;
}

/** 影子写输入：附真实投递结果 */
export type ReplyShadowPayload = ReplyEffectPayload & { delivered: boolean };

let replyEffectPort: ReplyEffectPort | null = null;

/** 注入/复位 effects 端口（宿主启动期调用一次；`null` ⇒ 关闭迁移与影子写） */
export function setReplyEffectPort(port: ReplyEffectPort | null): void {
  replyEffectPort = port;
}

/** 通知影子写（异常只 warn：对照数据缺失不得影响真实回传） */
async function notifyReplyShadow(input: ReplyShadowPayload): Promise<void> {
  const shadow = replyEffectPort?.shadow;
  if (!shadow) return;
  try {
    await shadow(input);
  } catch (err) {
    // @ignore-catch: 影子写失败不得影响真实回传（CS03）
    logger.warn('reply shadow port failed', {
      inboxItemId: input.inboxItemId,
      error: String(err),
    });
  }
}

/** 死信写入用的连接类型别名（`Database` 运行时是按需加载的） */
type DatabaseConnection = Database;

/**
 * P38 观察口径（2026-11-10）：把 outbound 返回值归一为「是否真的发出」。
 *
 * 为什么需要：`relayReplyToChannel` 主路径此前对 `sendInteractive/sendMarkdown/sendText`
 * **无条件** `sent = true`（只有抛错才降级），而插件式渠道常见形态是**返回 `{success:false}`
 * 不抛错**（如 `WebhookChannelPlugin.sendTextMessage` 捕获异常后返回失败结果）⇒
 * 真实失败被记成 `delivered=true`，影子队列的差异率分子恒为 0，观察期数据失真。
 *
 * 归一规则（保守、向后兼容）：
 * - 返回对象且带 `success` 字段 ⇒ **只认 `success === true`**；
 * - 返回 `void` / `boolean` / 无 `success` 的对象（旧适配器）⇒ 视为已发出（行为不变）。
 */
export function isSendDelivered(result: unknown): boolean {
  if (result && typeof result === 'object' && 'success' in result) {
    return (result as { success?: unknown }).success === true;
  }
  return true;
}

/**
 * 将 Inbox 回复结果回传给渠道
 *
 * 根据渠道能力降级选择通知方式：
 *   InteractiveCard（按钮审批） > Markdown > 纯文本
 */
export async function relayReplyToChannel(
  inboxItem: InboxItem,
  options: { fromQueue?: boolean } = {}
): Promise<boolean> {
  if (!isReplyEnabled()) {
    return false;
  }

  const otel = getOTelTracing();
  const span = otel.startSpanSafe('inbox.relayReply', {
    'inbox.id': inboxItem.id,
    'inbox.channelId': inboxItem.channelId ?? 'unknown',
    'inbox.traceId': inboxItem.traceId ?? '',
  });
  /** 真实投递结果（影子对照的 `delivered` 侧；只有实际发出才可能为 true） */
  let delivered = false;

  try {
    if (!inboxItem.channelSessionId || !inboxItem.channelId) {
      logger.info('relayReplyToChannel: no channel reference, skipping', {
        inboxId: inboxItem.id,
      });
      otel.endSpanSafe(span, SpanStatusCode.OK);
      return false;
    }

    // P38-b-3：开关开启且**不是**队列派发 ⇒ 入队后立即返回（真实投递交给扫描器）。
    // 入队失败 ⇒ 回落直接回传（不丢用户可见回复）。
    if (!options.fromQueue && feature('EFFECT_REPLY_MIGRATION')) {
      if (await tryEnqueueReplyEffect(inboxItem)) {
        logger.info('Inbox reply queued for delivery (effects)', {
          inboxId: inboxItem.id,
          channelName: inboxItem.channelId,
        });
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return true;
      }
    }

    const channelName = inboxItem.channelId;
    const channel = channelRegistry.get(channelName);

    if (!channel) {
      logger.warn('relayReplyToChannel: channel not found', {
        channelName,
        inboxId: inboxItem.id,
      });
      otel.endSpanSafe(span, SpanStatusCode.ERROR, 'channel_not_found');
      return false;
    }

    // 查找对应的 IChannelPlugin 实例获取 OutboundAdapter
    const plugin = channelBootstrapper.getPluginInstance(channelName);
    const outbound = plugin?.outbound;
    // 2026-11-10（重复回执收敛）：按渠道**能力**预选档位 —— 显式 `false` 时跳过该档，
    // 避免"不支持也 fallback 到 sendText"导致同一封回执被重复发送
    // （webhook interactive/markdown 均为 false，修复前每次回传会发 3 档 × 3 重试 = 9 次）。
    const capabilities = (
      plugin as { capabilities?: { interactive?: boolean } } | undefined
    )?.capabilities;
    const meta = (
      plugin as { meta?: { markdownCapable?: boolean } } | undefined
    )?.meta;
    const supportsInteractive = capabilities?.interactive !== false;
    const supportsMarkdown = meta?.markdownCapable !== false;

    const content = _formatReplyMessage(inboxItem);
    const target =
      inboxItem.channelConversationId ?? inboxItem.channelSessionId;

    if (!outbound) {
      // fallback: 使用 ChannelRegistry 的 sendMessage
      const regChannel = channelRegistry.get(channelName);
      if (!regChannel) {
        logger.warn('relayReplyToChannel: channel not found', {
          channelName,
          inboxId: inboxItem.id,
        });
        otel.endSpanSafe(span, SpanStatusCode.ERROR, 'channel_not_found');
        return false;
      }
      await regChannel.sendMessage(target, content);
      delivered = true;
    } else {
      let sent = false;

      // 优先使用 sendInteractive（支持按钮的渠道），失败时降级到 sendMarkdown → sendText
      if (
        supportsInteractive &&
        typeof (outbound as unknown as Record<string, Function>)
          .sendInteractive === 'function'
      ) {
        try {
          const res = await outbound.sendInteractive(target, {
            title: inboxItem.status === 'expired' ? '审批已过期' : '审批结果',
            content,
            color: inboxItem.reply === 'approve' ? 'green' : 'red',
          });
          // P38（2026-11-10）：插件返回 `{success:false}` 不抛错 ⇒ 必须按失败处理并继续降级
          sent = isSendDelivered(res);
        } catch (e) {
          logger.warn('sendInteractive 失败，降级到 sendMarkdown/sendText', {
            channelName,
            inboxId: inboxItem.id,
            error: String(e),
          });
        }
      }
      if (
        !sent &&
        supportsMarkdown &&
        typeof (outbound as unknown as Record<string, Function>)
          .sendMarkdown === 'function'
      ) {
        try {
          const res = await (
            outbound as unknown as Record<string, Function>
          ).sendMarkdown(target, content);
          sent = isSendDelivered(res);
        } catch (e) {
          logger.warn('sendMarkdown 失败，降级到 sendText', {
            channelName,
            inboxId: inboxItem.id,
            error: String(e),
          });
        }
      }
      if (!sent && typeof outbound.sendText === 'function') {
        try {
          const res = await outbound.sendText(target, content);
          sent = isSendDelivered(res);
        } catch (e) {
          logger.warn('sendText 失败（无更多降级档）', {
            channelName,
            inboxId: inboxItem.id,
            error: String(e),
          });
        }
      }
      if (!sent) {
        logger.warn('relayReplyToChannel: no usable outbound adapter', {
          channelName,
          inboxId: inboxItem.id,
        });
      }
      delivered = sent;
    }

    logger.info('Inbox reply relayed to channel', {
      inboxId: inboxItem.id,
      channelName,
      status: inboxItem.status,
      traceId: inboxItem.traceId,
    });
    otel.endSpanSafe(span, SpanStatusCode.OK);
    // P38-b-2 影子对照：只写队列、不派发；异常在端口内吞掉（不影响真实回传）
    await notifyReplyShadow({
      inboxItemId: inboxItem.id,
      channelId: channelName,
      channelSessionId: inboxItem.channelSessionId,
      conversationId: inboxItem.channelConversationId,
      reply: inboxItem.reply,
      delivered,
    });
    return delivered;
  } catch (err) {
    // @ignore-catch: 回传失败不阻塞 Inbox 主流程
    // ── 指数退避重试 + 死信队列 ──
    const retryResult = await _retryWithBackoff(
      () => _sendWithAdapter(inboxItem),
      3,
      [1000, 4000, 15000]
    );

    if (!retryResult.success) {
      await _writeDeadLetter(inboxItem);
      await handleError(err, {
        module: 'channels:inboxReply',
        action: 'relayReplyToChannel',
        context: { inboxId: inboxItem.id, channelName: inboxItem.channelId },
      });
      logger.warn('Inbox reply dead-lettered after 3 retries', {
        inboxId: inboxItem.id,
        channelName: inboxItem.channelId,
      });
    }
    // P38-b-2 影子对照（含重试成功的情形）：只写队列、不派发
    await notifyReplyShadow({
      inboxItemId: inboxItem.id,
      channelId: inboxItem.channelId ?? 'unknown',
      channelSessionId: inboxItem.channelSessionId,
      conversationId: inboxItem.channelConversationId,
      reply: inboxItem.reply,
      delivered: retryResult.success,
    });
    otel.recordError(span, err instanceof Error ? err : new Error(String(err)));
    otel.endSpanSafe(span, SpanStatusCode.ERROR, String(err));
    return retryResult.success;
  }
}

/**
 * 入队 `reply` effect（开关开启且端口已注入）。
 *
 * @returns `true` = 已入队（本次不再直发）；`false` = 端口未注入 / 开关关闭 / 入队失败
 *          ⇒ 调用方回落直接回传
 */
async function tryEnqueueReplyEffect(inboxItem: InboxItem): Promise<boolean> {
  const enqueue = replyEffectPort?.enqueue;
  if (!enqueue) return false;
  try {
    return await enqueue({
      inboxItemId: inboxItem.id,
      channelId: inboxItem.channelId ?? '',
      channelSessionId: inboxItem.channelSessionId,
      conversationId: inboxItem.channelConversationId,
      reply: inboxItem.reply,
    });
  } catch (err) {
    // @ignore-catch: 入队失败 ⇒ 回落直接回传（不丢用户可见回复）
    logger.warn('reply effect enqueue failed; falling back to direct relay', {
      inboxItemId: inboxItem.id,
      channelId: inboxItem.channelId,
      error: String(err),
    });
    return false;
  }
}

/**
 * 通知渠道：审批项已过期
 */
export async function notifyExpired(inboxItem: InboxItem): Promise<void> {
  if (!isReplyEnabled()) {
    return;
  }

  if (!inboxItem.channelSessionId || !inboxItem.channelId) {
    return;
  }

  const otel = getOTelTracing();
  const span = otel.startSpanSafe('inbox.notifyExpired', {
    'inbox.id': inboxItem.id,
    'inbox.channelId': inboxItem.channelId,
  });

  try {
    const channelName = inboxItem.channelId;
    const plugin = channelBootstrapper.getPluginInstance(channelName);
    const outbound = plugin?.outbound;
    const target =
      inboxItem.channelConversationId ?? inboxItem.channelSessionId;
    const message = `审批「${inboxItem.title}」已因超时而失效。`;

    if (outbound?.sendText) {
      await outbound.sendText(target, message);
    } else {
      const channel = channelRegistry.get(channelName);
      if (channel) {
        await channel.sendMessage(target, message);
      }
    }

    logger.info('Expired notification sent to channel', {
      inboxId: inboxItem.id,
      channelName,
      traceId: inboxItem.traceId,
    });
    otel.endSpanSafe(span, SpanStatusCode.OK);
  } catch (err) {
    await handleError(err, {
      module: 'channels:inboxReply',
      action: 'notifyExpired',
      context: { inboxId: inboxItem.id, channelName: inboxItem.channelId },
    });
    otel.recordError(span, err instanceof Error ? err : new Error(String(err)));
    otel.endSpanSafe(span, SpanStatusCode.ERROR, String(err));
  }
}

/** 格式化审批回复消息 */
function _formatReplyMessage(inboxItem: InboxItem): string {
  const status = inboxItem.status === 'expired' ? '已过期' : '已完成';
  const verb =
    inboxItem.reply === 'approve'
      ? '已批准'
      : inboxItem.reply === 'reject'
        ? '已拒绝'
        : '已处理';

  let msg = `${verb}：${inboxItem.title}`;

  if (
    inboxItem.reply &&
    inboxItem.reply !== 'approve' &&
    inboxItem.reply !== 'reject'
  ) {
    msg += `\n回复：${inboxItem.reply}`;
  }

  if (inboxItem.traceId) {
    msg += `\n[trace: ${inboxItem.traceId}]`;
  }

  return msg;
}

// ─── 重试 + 死信机制 ───

async function _sendWithAdapter(inboxItem: InboxItem): Promise<boolean> {
  const channelName = inboxItem.channelId!;
  const plugin = channelBootstrapper.getPluginInstance(channelName);
  const outbound = plugin?.outbound;
  const target = inboxItem.channelConversationId ?? inboxItem.channelSessionId!;
  const content = _formatReplyMessage(inboxItem);

  if (outbound?.sendText) {
    const result = await outbound.sendText(target, content);
    return result.success;
  }
  const channel = channelRegistry.get(channelName);
  if (channel) {
    return await channel.sendMessage(target, content);
  }
  return false;
}

async function _retryWithBackoff(
  fn: () => Promise<boolean>,
  maxRetries: number,
  delays: number[]
): Promise<{ success: boolean }> {
  // KB-R01-RETRY（2026-08-29）：自建 for 循环重试 → withRetry 标准实现。
  // fn 返回 false（发送失败）时抛 RetryableError → isRetryableError 命中重试；
  // 退避对齐原 delays 序列（首延迟 delays[0]，封顶末位 delays[last]）。
  try {
    await withRetry(
      async () => {
        const ok = await fn();
        if (!ok) throw new RetryableError('send failed');
      },
      {
        maxRetries: maxRetries - 1,
        initialDelayMs: delays[0] ?? 1000,
        backoffMultiplier: 2,
        maxDelayMs: delays[delays.length - 1] ?? 15000,
      }
    );
    return { success: true };
  } catch {
    return { success: false };
  }
}

async function _writeDeadLetter(inboxItem: InboxItem): Promise<void> {
  // 每次写死信都新开连接 ⇒ 用 finally 保证关掉：原来只在成功路径 `db.close()`，
  // DDL/INSERT 抛错时连接与分区 `app.db` 句柄会残留（Windows 上让删租户目录 `blocked`）。
  // 运行时仍是动态 import；`import type` 只在编译期取类型（擦除后无静态依赖）。
  let db: DatabaseConnection | null = null;
  try {
    const { resolveTenantDbPath } = await import('@openliri/infra/environment');
    const { Database } = await import('@openliri/infra/external');
    const { getRequestPrincipalKey } =
      await import('@openliri/kernel/identity/requestScope.js');
    // 租户级库（基础设施专项 §6.1）：死信表随请求身份落库（通道后台路径 ⇒ 本地共享库）
    const ownerKey = getRequestPrincipalKey();
    db = new Database(resolveTenantDbPath());
    await new Promise<void>((resolve, reject) => {
      db!.run(
        `CREATE TABLE IF NOT EXISTS inbox_reply_deadletter (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          inbox_id TEXT NOT NULL,
          channel_name TEXT NOT NULL,
          target TEXT NOT NULL,
          content TEXT NOT NULL,
          failed_at INTEGER NOT NULL,
          retry_count INTEGER NOT NULL DEFAULT 3,
          owner_key TEXT NOT NULL DEFAULT 'local:local'
        )`,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
    // 旧库（单身份）补列：无回调会被兼容层静默吞错 ⇒ 带回调，只对非重复列告警
    await new Promise<void>((resolve) => {
      db!.run(
        `ALTER TABLE inbox_reply_deadletter ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
        (err: Error | null) => {
          if (err && !/duplicate column/i.test(err.message)) {
            logger.warn('inbox_reply_deadletter 补 owner_key 列失败', {
              error: err.message,
            });
          }
          resolve();
        }
      );
    });
    await new Promise<void>((resolve, reject) => {
      db!.run(
        `INSERT INTO inbox_reply_deadletter (inbox_id, channel_name, target, content, failed_at, owner_key) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          inboxItem.id,
          inboxItem.channelId ?? '',
          inboxItem.channelConversationId ?? inboxItem.channelSessionId ?? '',
          _formatReplyMessage(inboxItem),
          Date.now(),
          ownerKey,
        ],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  } catch (err) {
    logger.warn('Failed to write dead letter', {
      inboxId: inboxItem.id,
      error: String(err),
    });
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭 / 关闭中：忽略
    }
  }
}
