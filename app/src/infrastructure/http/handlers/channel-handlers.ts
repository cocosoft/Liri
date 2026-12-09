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

import type http from 'http';
import { randomUUID } from 'crypto';
import { sendError, readRequestBody, type HandlerCtx } from './handler-utils';
import { getLogger, getMetricsService } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  messageTraceBuffer,
  getMessageTraceStore,
  getDeliveryTraceStore,
  DELIVERY_TRACE_STATUS,
} from '@modules/channels';
import type { DeliveryTraceStatus } from '@modules/channels';
import {
  describeChannelUnavailable,
  getChannelCatalogEntry,
  isChannelDroppedByBuild,
} from '@modules/channels/ChannelCatalog';
import type { IChannelPlugin } from '@modules/channels/types/IChannel';
import type { PreChatHook } from '@modules/channels/routing/messageRouterContract';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { feature as buildFeature } from 'bun:bundle';

const logger = getLogger('infrastructure:http:handlers:channel-handlers');

/**
 * 获取渠道解密后的配置（P0-4：DB 中敏感字段为密文，回显/恢复/合并前统一解密）
 */
async function getDecryptedOptions(
  channelId: string
): Promise<Record<string, unknown>> {
  const { ChannelSecretStore } =
    await import('@modules/channels/secrets/ChannelSecretStore');
  return ChannelSecretStore.getInstance().get(channelId);
}

/**
 * 获取渠道配置的**回显视图**（容错）：坏密文字段被跳过并回报
 *
 * 与 `getDecryptedOptions()` 的分工（2026-10-22，前端巡检 BUG-01）：
 * 列表回显不得因单条密文损坏而整表 500；写入/连接路径仍走 fail-closed 的 `get()`。
 */
async function getDisplayOptions(channelId: string): Promise<{
  config: Record<string, unknown>;
  unreadableFields: string[];
}> {
  const { ChannelSecretStore } =
    await import('@modules/channels/secrets/ChannelSecretStore');
  const { credentials, unreadableFields } =
    ChannelSecretStore.getInstance().getForDisplay(channelId);
  return { config: credentials, unreadableFields };
}

/**
 * 获取自动回复预处理钩子（懒加载，全进程唯一）。
 *
 * - 守卫与统计实现见 `app/src/auto-reply/preChatAutoReply.ts`（经服务层端口取用引擎，channels 包不 import app，D2）；
 * - v1 仅 DM、bot/自身过滤、发送者冷却、每分钟上限均在钩子内判定；
 * - 取用失败 ⇒ 返回 `undefined` 并留痕：自动回复是增强能力，**不得**阻断入站（D4 fail-open）。
 */
async function getPreChatAutoReplyHook(): Promise<PreChatHook | undefined> {
  try {
    // ⚠️ `auto-reply` 模块**无 `@modules/*` 别名**（同 `coreApiAppDepsFacades.ts`）⇒ 相对路径
    const { initPreChatAutoReplyHook } =
      await import('../../../auto-reply/index');
    const port = await getCoreAPI().getAutoReplyPort();
    return await initPreChatAutoReplyHook((message, channel, sender) =>
      port.process(message, channel, sender)
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'auto_reply_hook_init',
    });
    return undefined;
  }
}

// 通道动态注册元信息统一取自 `channels/channelCatalog.ts`（单一事实源）
// 2026-09-30 · 台账 D-134：此处曾维护**独立的副本**（26 条，与 `setupChannels` 逐字重复），已收敛。

// ========== Channel Handlers ==========

/**
 * #21（2026-10-30）：**未注册渠道的回显条目**（纯函数，便于单测）。
 *
 * 关键点：`enabled` 取 **DB 配置**（`channel_configs.enabled`），不再固定 `false` ——
 * 原实现把 DB 里的启用状态丢掉，UI 只能显示"已启用 0"，与 DB 的 `enabled=1` 直接冲突。
 */
export function buildUnregisteredChannelEntry(params: {
  def: { type: string; name: string };
  /** DB 配置（未配置 ⇒ `undefined`） */
  config?: { enabled?: boolean; options?: Record<string, unknown> };
  /** 回显视图（解密后的凭据；坏密文字段单独回报） */
  display?: { config: Record<string, unknown>; unreadableFields: string[] };
  /** 是否被本构建裁剪（`DROP_*`） */
  droppedByBuild: boolean;
}): Record<string, unknown> {
  const { def, config, display, droppedByBuild } = params;
  return {
    id: def.type,
    name: def.name,
    type: def.type,
    enabled: config?.enabled ?? false,
    connected: false,
    registered: false,
    // 未注册原因要可读（构建裁剪 vs 本实例未注册），不再只给一个 false
    unregisteredReason: droppedByBuild ? 'dropped_by_build' : 'not_registered',
    config: display?.config ?? {},
    unreadableCredentialFields: display?.unreadableFields ?? [],
  };
}

/**
 * #21（2026-10-30）：**开关无法生效**时的可读错误（纯函数）。
 *
 * 三种情形必须区分：① 构建裁剪（本变体没有该渠道）；② 已知但本实例未注册
 * （未导入 / 未过启用判据）⇒ `ENOT_REGISTERED`；③ 完全未知 ⇒ `CHANNEL_UNKNOWN`。
 */
export function describeChannelToggleFailure(
  channelId: string,
  flags: { droppedByBuild: boolean; known: boolean }
): { status: number; code: string; message: string } {
  if (flags.droppedByBuild) {
    return {
      status: 404,
      code: 'CHANNEL_DROPPED_BY_BUILD',
      message: describeChannelUnavailable(channelId),
    };
  }
  if (flags.known) {
    return {
      status: 409,
      code: 'ENOT_REGISTERED',
      message:
        `通道 ${channelId} 未在本实例注册（未导入或未通过启用判据），开关不会生效；` +
        '请先在凭据配置或环境变量中启用它并重启后再试',
    };
  }
  return {
    status: 404,
    code: 'CHANNEL_UNKNOWN',
    message: `未知通道：${channelId}`,
  };
}

/**
 * 列出所有通道
 */
export async function handleListChannels(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { channelRegistry } = await import('@modules/channels');
    const { ALL_CHANNEL_DEFS } =
      await import('@modules/channels/setupChannels');

    // 已注册通道 → map
    const registeredMap = new Map<string, Record<string, unknown>>();
    for (const ch of channelRegistry.getAll()) {
      const cfg = channelRegistry.getConfig(ch.name);
      // BUG-01：回显走容错读取，单条密文损坏只标记该渠道，不阻断整个列表
      const display = cfg?.options
        ? await getDisplayOptions(ch.name)
        : { config: {}, unreadableFields: [] };
      registeredMap.set(ch.name, {
        id: ch.name,
        name: ch.name,
        type: ch.type,
        // 优先使用 DB 持久化的 enabled 状态，而非 ChannelInterface 的硬编码值
        enabled: cfg?.enabled ?? ch.enabled,
        connected: ch.connected,
        // P0-4：敏感字段密文落库，回显前解密
        config: display.config,
        // 需用户重填凭据的字段（空数组 ⇒ 全部可读）
        unreadableCredentialFields: display.unreadableFields,
      });
    }

    // 合并：全部候选 + 已注册数据
    const result: Array<Record<string, unknown>> = [];
    for (const def of ALL_CHANNEL_DEFS) {
      const registered = registeredMap.get(def.type);
      if (registered) {
        // 已注册的保留实际数据，但名使用定义中的显示名
        result.push({ ...registered, name: def.name, registered: true });
        continue;
      }
      // #21（2026-10-30）：**未注册也要回显 DB 配置** —— 原实现直接返回
      // `enabled:false` 丢掉 `channel_configs.enabled=1`，造成"DB 说启用、UI 说未启用"
      // 的双口径（实测 3 条 enabled=1 全部显示为已禁用）。
      const cfg = channelRegistry.getConfig(def.type);
      const display = cfg?.options
        ? await getDisplayOptions(def.type)
        : { config: {}, unreadableFields: [] };
      result.push(
        buildUnregisteredChannelEntry({
          def,
          config: cfg,
          display,
          droppedByBuild: isChannelDroppedByBuild(def.type),
        })
      );
    }

    // 追加注册了但不在候选表中的通道（如有）
    for (const [name, reg] of registeredMap) {
      if (!ALL_CHANNEL_DEFS.some((d) => d.type === name)) {
        result.push(reg);
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 获取通道详情
 */
export async function handleGetChannel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  channelId: string
): Promise<void> {
  try {
    const { channelRegistry } = await import('@modules/channels');
    const channel = channelRegistry.get(channelId);
    if (!channel) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Channel not found' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: channel.name,
        name: channel.name,
        type: channel.type,
        enabled: channel.enabled,
        connected: channel.connected,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 切换通道启用状态
 */
export async function handleToggleChannel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  channelId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { enabled } = JSON.parse(body);
    const { channelRegistry } = await import('@modules/channels');
    const channel = channelRegistry.get(channelId);
    if (!channel) {
      // 尝试动态注册（可能 registry 状态已丢失）
      const dynRegistered = await tryDynamicRegister(channelId, undefined);
      if (!dynRegistered) {
        // #21（2026-10-30）：区分三种"开关点了也不生效"的原因，不再只给 404。
        const failure = describeChannelToggleFailure(channelId, {
          droppedByBuild: isChannelDroppedByBuild(channelId),
          known: getChannelCatalogEntry(channelId) !== undefined,
        });
        res.writeHead(failure.status, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: failure.code, message: failure.message },
          })
        );
        return;
      }
    }
    // 先持久化 enabled 状态（确保重启后恢复）
    channelRegistry.updateConfig(channelId, { enabled });

    if (enabled) {
      const connectSuccess = await channelRegistry.connect(channelId);
      if (!connectSuccess) {
        // #21：连接失败必须把落盘的 enabled **回滚**，否则 DB 停在 enabled=1、
        // 运行时却是断开态 ⇒ UI 与真实状态长期不一致（实测正是这种"静默无效"）。
        channelRegistry.updateConfig(channelId, { enabled: false });
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: false,
            id: channelId,
            enabled: false,
            error: {
              code: 'CHANNEL_CONNECT_FAILED',
              message: `通道 ${channelId} 连接失败，已回滚为禁用；请检查配置后重试`,
            },
          })
        );
        return;
      }
    } else {
      await channelRegistry.disconnect(channelId);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, id: channelId, enabled }));
    broadcastEvent?.('channel:toggled', { id: channelId, enabled });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 删除通道
 */
export async function handleDeleteChannel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  channelId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const { channelRegistry } = await import('@modules/channels');
    const result = channelRegistry.unregister(channelId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: result }));
    broadcastEvent?.('channel:deleted', { id: channelId });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 更新通道配置
 */
export async function handleUpdateChannel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  channelId: string,
  broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsedBody = body ? JSON.parse(body) : {};
    const { enabled, name, config } = parsedBody;

    // 仅切换启用/禁用
    if (enabled === undefined && name === undefined && config === undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'At least one of enabled/name/config is required',
          },
        })
      );
      return;
    }

    const { channelRegistry } = await import('@modules/channels');
    const channel = channelRegistry.get(channelId);
    if (!channel) {
      // 尝试动态注册：前端凭据足够时自动创建并注册通道插件
      const dynRegistered = await tryDynamicRegister(
        channelId,
        config as Record<string, unknown> | undefined,
        broadcastEvent
      );
      if (!dynRegistered) {
        // 主包瘦身 R4：配置写入失败时给出可操作原因（裁剪 vs 未知 type），
        // 保留 404 状态码以维持前端契约
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: isChannelDroppedByBuild(channelId)
                ? 'CHANNEL_DROPPED_BY_BUILD'
                : 'CHANNEL_UNKNOWN',
              message: describeChannelUnavailable(channelId),
            },
          })
        );
        return;
      }
    }

    // 更新配置
    const channelAfterDyn = channelRegistry.get(channelId)!;
    channelRegistry.updateConfig(channelId, {
      name: name,
      enabled: enabled,
      options: config as Record<string, unknown> | undefined,
    });

    // 同步写入统一凭据存储（使 ChannelSecretStore 查询可用）
    if (
      config &&
      typeof config === 'object' &&
      Object.keys(config).length > 0
    ) {
      const { ChannelSecretStore } =
        await import('@modules/channels/secrets/ChannelSecretStore');
      ChannelSecretStore.getInstance().set(
        channelId,
        config as Record<string, unknown>
      );
    }

    // 如果 enabled 有变化，执行连接/断开
    if (enabled !== undefined) {
      if (enabled) {
        await channelRegistry.connect(channelId);
      } else {
        await channelRegistry.disconnect(channelId);
      }
    }

    // 读取最新状态
    const latestConfig = channelRegistry.getConfig(channelId);
    const latestChannel = channelRegistry.get(channelId);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: channelId,
        name: name || channelAfterDyn.name,
        type: channelAfterDyn.type,
        enabled: enabled !== undefined ? enabled : channelAfterDyn.enabled,
        connected: latestChannel?.connected ?? channelAfterDyn.connected,
        registered: true,
        // P0-4：DB 中敏感字段为密文，回显解密
        config: latestConfig?.options
          ? await getDecryptedOptions(channelId)
          : {},
      })
    );

    broadcastEvent?.('channel:updated', { id: channelId, enabled, name });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 批量应用通道配置
 */
export async function handleApplyChannelConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { channelRegistry } = await import('@modules/channels');

    // 获取所有已持久化的配置
    const savedConfigs = channelRegistry.getAllConfigs();

    // 对每个已保存但未注册的通道，尝试动态注册
    let registeredCount = 0;
    const errors: string[] = [];
    for (const config of savedConfigs) {
      const existing = channelRegistry.get(config.type);
      if (!existing) {
        // P0-4：DB 中敏感字段为密文，动态注册前解密（否则 applyConfig 拿到密文连接失败）
        const decrypted = await getDecryptedOptions(config.type);
        const dynRegistered = await tryDynamicRegister(config.type, decrypted);
        if (dynRegistered) {
          registeredCount++;
          // 恢复持久化的配置（含 enabled 状态）——options 保留原样（密文或明文）
          channelRegistry.updateConfig(config.type, {
            name: config.name,
            enabled: config.enabled,
            options: config.options,
          });
        } else {
          // 主包瘦身 R4：此前这里静默跳过（接口仍返回 success，用户只看到"通道没起来"）。
          // 目录里没有该 type ⇒ 报出可操作原因（编译期裁剪 / 未知 type）。
          const unavailable = describeChannelUnavailable(config.type);
          logger.warning(unavailable);
          errors.push(unavailable);
        }
      }
    }

    // 连接所有已启用的通道
    const enabledChannels = channelRegistry.getEnabled();
    let connectedCount = 0;

    for (const channel of enabledChannels) {
      try {
        await channel.connect();
        connectedCount++;
      } catch (e) {
        const msg = `连接通道失败: ${channel.name} — ${e instanceof Error ? e.message : String(e)}`;
        logger.warning(msg);
        errors.push(msg);
      }
    }

    logger.info('通道配置应用完成', {
      registered: registeredCount,
      connected: connectedCount,
      errors: errors.length,
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success: true,
        registered: registeredCount,
        connected: connectedCount,
        errors: errors.length > 0 ? errors : undefined,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:channel',
      action: 'apply_channel_config',
    });
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: {
          message: '配置应用失败',
          detail: err instanceof Error ? err.message : String(err),
        },
      })
    );
  }
}

// ========== Channel Registration Helpers ==========

/**
 * 尝试动态注册未注册的通道（前端提供凭据时自动注册）
 */
async function tryDynamicRegister(
  channelType: string,
  config?: Record<string, unknown>,
  _broadcastEvent?: (event: string, data: Record<string, unknown>) => void
): Promise<boolean> {
  const entry = getChannelCatalogEntry(channelType);
  if (!entry) return false;

  try {
    // 动态导入插件模块
    const mod = await entry.load();
    const plugin = mod[entry.exportKey] as IChannelPlugin | undefined;
    if (!plugin) {
      logger.warning(
        `tryDynamicRegister: 未找到插件导出 — ${channelType}/${entry.exportKey}`
      );
      return false;
    }

    // 1. 注册到 ChannelRegistry（B-2/B-4：交插件本体，由注册中心**一次投影**
    //    —— 凭据解析器取注册中心构造期注入的实现，不再二次适配）
    const { channelRegistry } = await import('@modules/channels');
    channelRegistry.register(plugin);

    // 2. 注册到 ChannelBootstrapper
    const { channelBootstrapper } =
      await import('@modules/channels/bootstrap/ChannelBootstrapper');
    channelBootstrapper.registerPluginChannel(channelType, () => plugin);

    // 3. 写入配置（合并前端传入的凭据）
    // P0-4：已存配置可能为密文，先解密再与前端明文合并，最后统一加密落库
    const { encryptOptions } =
      await import('@modules/channels/secrets/encryption');
    const existingDecrypted = await getDecryptedOptions(channelType);
    channelRegistry.updateConfig(channelType, {
      name: entry.name,
      enabled: false,
      options: encryptOptions({
        ...existingDecrypted,
        ...(config || {}),
      }),
    });

    // 4. 绑定入站消息处理器
    bindInboundHandler(channelType, plugin);

    return true;
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:channel',
      action: 'try_dynamic_register',
      context: { channelType },
    });
    return false;
  }
}

/** 绑定入站消息 → AI → 出站 回路 */
function bindInboundHandler(channelType: string, plugin: IChannelPlugin): void {
  // 捕获到局部量：闭包内 `plugin.inbound` 的窄化会失效，故先取出并判空
  const inbound = plugin.inbound;
  if (!inbound) return;

  const _processingMessages = new Set<string>();

  /**
   * 跟踪待重试的出站回复（用于断点恢复）
   *
   * 📝 R01-003 已登记架构例外（architecture-compliance.md 已知例外表，2026-08-21 永久）：
   * 本结构 + schedulePendingFlush() = "跨 N 条独立 onOutbound 失败消息的批处理延迟调度状态机"，
   * 语义与 R01-003 要禁止的"对单个请求做线性 for-重试"不同：
   *   ① 每条失败消息有独立 pending.lastAttemptAt（距上次发 ≥10s 才允许重试）
   *   ② setInterval 15s 轮询整张共享 Map（非单条消息的 await 串行）
   *   ③ 定时器懒启动（入队时 schedulePendingFlush）+ 空自动 clearInterval
   *   ④ 同一 tick 可并发重试多条消息（不是 withRetry 一条 Promise 串行）
   * 硬套 utils/withRetry 需为每条消息额外造 setTimeout/for/drain 三重管理，代码更难维护
   * （对齐 session/platform/WebhookPlatform.ts 的 flushPendingQueue 同类登记）
   */
  const _pendingOutboundReplies = new Map<
    string,
    {
      target: string;
      content: string;
      retryCount: number;
      lastAttemptAt: number;
      channelType: string;
    }
  >();

  /** 定期重试待发送的失败回复 */
  let _retryTimer: ReturnType<typeof setInterval> | null = null;
  function schedulePendingFlush(): void {
    if (_retryTimer) return;
    _retryTimer = setInterval(async () => {
      if (_pendingOutboundReplies.size === 0) return;
      const now = Date.now();
      for (const [key, pending] of _pendingOutboundReplies) {
        // 至少等待 10 秒再重试
        if (now - pending.lastAttemptAt < 10_000) continue;
        pending.lastAttemptAt = now;
        try {
          await plugin.outbound.sendText(pending.target, pending.content);
          _pendingOutboundReplies.delete(key);
          logger.info(`[${channelType}] 待发送消息重试成功`, { key });
        } catch (err) {
          pending.retryCount++;
          if (pending.retryCount >= 3) {
            _pendingOutboundReplies.delete(key);
            void handleError(err, {
              module: 'infra:handler:channel',
              action: 'outbound_retry_exhausted',
              context: {
                channelType,
                target: pending.target,
                retryCount: pending.retryCount,
              },
            });
          } else {
            logger.warn(
              `[${channelType}] 消息发送重试 ${pending.retryCount}/3 失败`,
              {
                error: String(err),
              }
            );
          }
        }
      }
      // 全部完成则停止定时器
      if (_pendingOutboundReplies.size === 0 && _retryTimer) {
        clearInterval(_retryTimer);
        _retryTimer = null;
      }
    }, 15_000);
    // P2-2：`unref()` —— 待发送回复重试属**可放弃的周期性维护**（队列空即自停）；
    // 不 unref 时，只短暂挂载过该模块的 CLI/脚本会被这个 15s 轮询挂住（lint:unref 存量项）。
    _retryTimer.unref();
  }

  inbound.setMessageHandler(async (message) => {
    // 帧级去重兜底（routeChannelMessage 内部另有 messageId/内容级去重）
    if (_processingMessages.has(message.messageId)) return;
    _processingMessages.add(message.messageId);

    try {
      const sender = message.senderName || message.senderId || 'unknown';
      const label = channelType.toUpperCase();
      logger.info(`[${label}] ${sender}`, { content: message.content });

      const coreAPI = getCoreAPI();

      // 2026-08-06（P0-3）：动态注册通道统一走 routeChannelMessage 单管线，
      // 与 env 注册通道共享帧验证 + DM 策略授权 + 去重 + 共享会话写入 + Inbox 桥接。
      // 原内联实现的 120s 超时由路由内部 CHAT_TIMEOUT_MS 承担；进度推送由出站回调保留。
      const { routeChannelMessage } =
        await import('@modules/channels/routing/messageRouter');
      await routeChannelMessage(message, {
        coreAPI,
        channelName: channelType,
        enableTracing: true,
        preChatHook: await getPreChatAutoReplyHook(),
        dmPolicy: {
          policy: plugin.security?.dmPolicy ?? 'open',
          allowFrom: plugin.security?.allowFrom ?? [],
        },
        onOutbound: async (content, target) => {
          logger.info(`[${label}] Liri reply`, { content });

          if (!plugin.outbound) return;

          // 发送回复（失败时加入重试队列）
          try {
            await plugin.outbound.sendText(target, content);
          } catch (err) {
            logger.warn(`[${channelType}] 首次发送失败，加入重试队列`, {
              target,
              error: String(err),
            });
            const retryKey = `${target}_${message.messageId || Date.now()}`;
            _pendingOutboundReplies.set(retryKey, {
              target,
              content,
              retryCount: 0,
              lastAttemptAt: Date.now(),
              channelType,
            });
            schedulePendingFlush();
          }
        },
      });
    } catch (error) {
      await handleError(error, {
        module: 'infra:http',
        action: 'channel_inbound_message',
        context: { channelType, messageId: message.messageId },
      });
    } finally {
      setTimeout(() => {
        _processingMessages.delete(message.messageId);
      }, 3000);
    }
  });
  logger.info(`[${channelType}] 入站消息处理器已绑定`);
}

/**
 * 获取 weixin-cli 当前状态（含二维码扫码信息）
 */
export async function handleWechatCliStatus(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // 2026-10-20（P2）：`DROP_CHANNELS_ALL` 构建（core）不含任何通道 ⇒ 该端点不存在。
    // ⚠️ 必须写成**三元**而非 `if (...) return;` —— `bun:bundle` 的 DCE 只清理
    // **静态不可达分支**里的动态 import；写成前置 return 的话 import 仍会进产物
    // （实测：core bundle 残留 `src/channels/wechat/cli-manager`）。
    const wechat = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/wechat/cli-manager');

    if (!wechat) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'WeChat CLI channel is not included in this build',
          },
        })
      );
      return;
    }

    const status = wechat.WeixinCliManager.getInstance().getStatus();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: status }));
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * 移动端入站消息（P2.5，2026-10-20）
 * POST /v1/channels/mobile/messages
 *
 * 分工（方案 §2.6）：
 * - **入站两形态（互斥）**：文本 `{deviceId, text}` ⇒ 聊天路由；
 *   卡片动作 `{deviceId, action}` ⇒ 审批动作（G6，2026-11-14，直接复用
 *   `resolveInboxApproval`，不经过聊天路由）。
 * - **传输**：本端点挂在 `LocalHTTPService` 上 ⇒ 复用统一鉴权（Bearer / api-key / 登录 token）；
 * - **语义**：`mobile` 通道只做身份与规矩（`channelId='mobile'` ⇒ `CHANNEL_TOOL_POLICY` 自动按
 *   `messaging` 面裁剪，不含执行类）；
 * - **路由**：与其它通道共用 `routeChannelMessage` 单管线（帧验证 / 去重 / DM 策略 / Inbox 桥接）。
 *
 * ⚠️ 设备级短期 token 与入站审计**尚未接入**（后续批次）；当前边界 = LocalHTTPService 鉴权。
 */
export async function handleMobileInboundMessage(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // `DROP_CHANNELS_ALL`（core）不含任何通道 ⇒ 该端点不存在。
    // ⚠️ 与 wechat 同口径：动态 import 必须写在 `feature()` 的三元分支**内部**，否则 DCE 不清理。
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    // 设备凭据（短期 token）：缺省直接 401，不把请求体解析当作鉴权前置
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      await mobile.recordMobileAudit({
        kind: 'auth_denied',
        deviceId: 'unauthenticated',
        reason: 'missing device token',
      });
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'MOBILE_DEVICE_TOKEN_REQUIRED',
            message:
              'device token required (pair first: POST /v1/channels/mobile/pairing/verify)',
          },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }

    // G6（2026-11-14）：卡片按钮动作（同意 / 拒绝）—— 复用 `resolveInboxApproval`
    // 单一实现，不新增审批真源。带 `action` 的请求**不进入聊天路由**（与文本形态互斥）。
    const approvalAction = mobile.parseMobileApprovalActionBody(body);
    if (approvalAction) {
      if (!approvalAction.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: approvalAction.error } }));
        return;
      }

      const actionAuth = mobile.authorizeMobileRequest(
        authHeader,
        approvalAction.value.deviceId
      );
      if (!actionAuth.ok) {
        await mobile.recordMobileAudit({
          kind: 'auth_denied',
          deviceId: approvalAction.value.deviceId,
          reason: actionAuth.message,
        });
        res.writeHead(actionAuth.status, {
          'Content-Type': 'application/json',
        });
        res.end(
          JSON.stringify({
            error: {
              code: 'MOBILE_DEVICE_TOKEN_INVALID',
              message: actionAuth.message,
            },
          })
        );
        return;
      }

      const resolved = await mobile.resolveMobileApprovalAction(
        approvalAction.value.action
      );
      await mobile.recordMobileAudit({
        kind: 'approval_action',
        deviceId: actionAuth.deviceId,
        inboxItemId: approvalAction.value.action.i,
        decision: approvalAction.value.action.d,
        outcome: resolved.kind,
        success: resolved.ok,
      });

      const status = resolved.ok
        ? 200
        : resolved.kind === 'not_found'
          ? 404
          : resolved.kind === mobile.MOBILE_APPROVAL_RESOLVE_FAILED
            ? 500
            : 409;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: resolved.ok,
          inboxItemId: approvalAction.value.action.i,
          outcome: resolved.kind,
        })
      );
      return;
    }

    const parsed = mobile.parseMobileInboundBody(body);
    if (!parsed.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: parsed.error } }));
      return;
    }

    const auth = mobile.authorizeMobileRequest(
      authHeader,
      parsed.value.deviceId
    );
    if (!auth.ok) {
      await mobile.recordMobileAudit({
        kind: 'auth_denied',
        deviceId: parsed.value.deviceId,
        reason: auth.message,
      });
      res.writeHead(auth.status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'MOBILE_DEVICE_TOKEN_INVALID', message: auth.message },
        })
      );
      return;
    }

    const message = mobile.buildMobileMessageContext({
      // 身份以 **token** 为准（请求体 deviceId 仅用于一致性校验，防止串号）
      deviceId: auth.deviceId,
      conversationId: parsed.value.conversationId,
      text: parsed.value.text,
      messageId: parsed.value.messageId ?? randomUUID(),
    });

    const [{ routeChannelMessage }, { mobileChannelPlugin }] =
      await Promise.all([
        import('@modules/channels/routing/messageRouter'),
        import('@modules/channels/mobile'),
      ]);

    const result = await routeChannelMessage(message, {
      coreAPI: getCoreAPI(),
      channelName: 'mobile',
      enableTracing: true,
      preChatHook: await getPreChatAutoReplyHook(),
      // 移动端是「某人的 Liri」的接入端：设备信任由传输层 + 后续配对 token 承担
      dmPolicy: { policy: 'open', allowFrom: [] },
      onOutbound: async (content, target) => {
        // 出站统一走通道的 SSE sink（`event: mobile:message`）
        await mobileChannelPlugin.outbound.sendMarkdown(target, content);
      },
    });

    // 审计（旁路）：入站消息按 `data_access` 落盘，带 channel + deviceId
    await mobile.recordMobileAudit({
      kind: 'message_received',
      deviceId: auth.deviceId,
      conversationId: parsed.value.conversationId,
      messageId: message.messageId,
      textLength: parsed.value.text.length,
      success: result.valid,
      ...(result.errorCode ? { reason: result.errorCode } : {}),
    });

    if (!result.valid) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: result.errorCode,
            message: result.errorMessage,
          },
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, messageId: message.messageId }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 移动端配对：生成配对码（**桌面端**调用）
 * POST /v1/channels/mobile/pairing/code
 *
 * 配对码是"出示即授权"的短期凭据（6 位 / 5 分钟 / 最多 5 次尝试）；
 * 手机端首次配对可用现有 api-key 引导，换取短期设备 token 后**不再长期持有 api-key**。
 */
export async function handleMobilePairingStart(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let userId = 'desktop';
    if (raw.trim()) {
      try {
        const body = JSON.parse(raw) as { userId?: unknown };
        if (typeof body.userId === 'string' && body.userId.trim()) {
          userId = body.userId.trim();
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
        return;
      }
    }

    const { code } = mobile.startMobilePairing(userId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, code }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 移动端配对：校验配对码并签发**短期设备 token**（**手机端**调用）
 * POST /v1/channels/mobile/pairing/verify
 */
export async function handleMobilePairingVerify(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const mobile = buildFeature('DROP_CHANNELS_ALL')
      ? null
      : await import('@modules/channels/mobile');

    if (!mobile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Mobile channel is not included in this build' },
        })
      );
      return;
    }

    const raw = await readRequestBody(req);
    let body: { code?: unknown; deviceId?: unknown; deviceName?: unknown };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const deviceId =
      typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const deviceName =
      typeof body.deviceName === 'string' ? body.deviceName.trim() : deviceId;

    if (!code || !deviceId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'code and deviceId are required' },
        })
      );
      return;
    }

    const result = mobile.completeMobilePairing({
      code,
      deviceId,
      deviceName,
    });

    if (!result.ok) {
      await mobile.recordMobileAudit({
        kind: 'pairing',
        deviceId,
        success: false,
        reason: result.message,
      });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: result.message } }));
      return;
    }

    await mobile.recordMobileAudit({
      kind: 'pairing',
      deviceId,
      success: true,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        deviceId: result.deviceId,
        token: result.token,
        expiresAt: result.expiresAt,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

// ========== Channel Health（4.12 / P2-6）==========
/**
 * 获取所有通道字段渲染元数据（4.1 / P0-1）
 * GET /v1/channels/schema — 前端表单渲染依据，替代前端硬编码 PLATFORM_FIELDS
 */
export async function handleChannelSchema(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { buildChannelSchema } =
      await import('@modules/channels/config-metadata');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(buildChannelSchema()));
  } catch (err) {
    sendError(res, err);
  }
}

let _healthMonitorPromise: Promise<unknown> | null = null;

/**
 * 获取全局 ChannelHealthMonitor 实例（懒加载单例，避免每请求重复注册检查项）
 */
async function getChannelHealthMonitor(): Promise<ChannelHealthMonitorLike> {
  if (!_healthMonitorPromise) {
    _healthMonitorPromise = (async () => {
      const { channelRegistry } = await import('@modules/channels');
      const { ChannelHealthMonitor } =
        await import('@modules/channels/monitoring/ChannelHealthMonitor');
      const monitor = new ChannelHealthMonitor(channelRegistry, {
        autoStart: false,
      });
      monitor.registerAllChannels();
      return monitor;
    })();
  }
  return _healthMonitorPromise as Promise<ChannelHealthMonitorLike>;
}

/** ChannelHealthMonitor 最小接口（避免静态 import 违反模块边界 lint） */
interface ChannelHealthMonitorLike {
  getReport(): Promise<
    Array<{
      channelId: string;
      healthy: boolean;
      connected: boolean;
      latencyMs: number;
      status: string;
      error?: string;
    }>
  >;
  getStats(): Promise<{
    total: number;
    healthy: number;
    unhealthy: number;
    overallStatus: string;
  }>;
}

/**
 * 获取所有通道健康状态聚合（P2-6 / 4.12）
 * GET /v1/channels/health
 */
export async function handleChannelHealth(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const monitor = await getChannelHealthMonitor();
    const [channels, stats] = await Promise.all([
      monitor.getReport(),
      monitor.getStats(),
    ]);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ channels, stats }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 获取渠道模块可观测性指标（消息收发计数/拒绝原因/处理耗时/发送耗时）
 * GET /v1/channels/metrics
 *
 * 数据来源：ChannelMetrics 经 MetricsService 记录的 channels.* 系列指标。
 * 输出结构化 JSON（key 含 labels，count/sum/buckets/quantiles 视指标类型而定），
 * 供前端监控面板直接渲染。
 */
export async function handleChannelMetrics(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  logger.info('[TRACE] GET /v1/channels/metrics 请求开始', {
    method: req.method,
    url: req.url,
    timestamp: Date.now(),
  });

  try {
    const allMetrics = getMetricsService().getAllMetrics();
    const metrics: Array<Record<string, unknown>> = [];
    let counterGaugeCount = 0;
    let histogramCount = 0;

    for (const [key, metric] of allMetrics) {
      if (!key.startsWith('channels.')) continue;
      const entry: Record<string, unknown> = { key };
      const value = metric.get();
      if (typeof value === 'number') {
        entry.value = value;
        counterGaugeCount += 1;
      } else if (value && typeof value === 'object') {
        if (value.count !== undefined) entry.count = value.count;
        if (value.sum !== undefined) entry.sum = value.sum;
        if (value.buckets) entry.buckets = value.buckets;
        if (value.quantiles) entry.quantiles = value.quantiles;
        histogramCount += 1;
      }
      metrics.push(entry);
    }

    logger.info('[TRACE] GET /v1/channels/metrics 指标获取成功', {
      totalMetricsInStore: allMetrics.size,
      channelsMetrics: metrics.length,
      counterGaugeCount,
      histogramCount,
      metricKeys: metrics.map((m) => m.key),
      timestamp: Date.now(),
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ metrics, updatedAt: Date.now() }));
  } catch (err) {
    // sendError 内部会经 handleError 统一记录（Logger + ErrorTracker）
    logger.warning('[TRACE] GET /v1/channels/metrics 指标获取失败', {
      method: req.method,
      url: req.url,
      error: String(err),
      stack: err instanceof Error ? err.stack : undefined,
      timestamp: Date.now(),
    });
    sendError(res, err);
  }
}

// ========== Channel Realtime Monitor（渠道实时监控） ==========

/** ChannelRealtimeMonitor 最小接口（避免静态 import 违反模块边界 lint） */
interface ChannelRealtimeMonitorLike {
  start(): void;
  getStatusAll(): Array<Record<string, unknown>>;
  subscribeChannelEvents(
    callback: (event: Record<string, unknown>) => void
  ): () => void;
  forceReconnect(channelId: string): Promise<{
    recovered: boolean;
    error?: string;
  }>;
}

let _realtimeMonitorPromise: Promise<ChannelRealtimeMonitorLike> | null = null;

/** 获取全局 ChannelRealtimeMonitor 实例（懒加载单例，首次访问即启动探测循环） */
async function getRealtimeMonitor(): Promise<ChannelRealtimeMonitorLike> {
  if (!_realtimeMonitorPromise) {
    _realtimeMonitorPromise = (async () => {
      const { getChannelRealtimeMonitor } =
        await import('@modules/channels/monitoring/ChannelRealtimeMonitor');
      const monitor = getChannelRealtimeMonitor();
      monitor.start();
      return monitor as unknown as ChannelRealtimeMonitorLike;
    })();
  }
  return _realtimeMonitorPromise;
}

/**
 * 全部渠道实时状态快照（五态机 + 探测结果 + 重连计数 + 错误快照）
 * GET /v1/channels/monitor/status
 */
export async function handleChannelMonitorStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/monitor/status 请求开始', {
    url: req.url,
    timestamp: Date.now(),
  });
  try {
    const monitor = await getRealtimeMonitor();
    const channels = monitor.getStatusAll();
    logger.info('[TRACE] GET /v1/channels/monitor/status 快照获取成功', {
      channelCount: channels.length,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        channels,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/monitor/status 快照获取失败', {
      error: String(err),
      stack: err instanceof Error ? err.stack : undefined,
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 渠道实时事件流（SSE）
 * GET /v1/channels/monitor/stream
 *
 * 连接即推全量快照（event: snapshot），之后增量推送
 * status_change / reconnecting / recovered / probe_failed，15s 心跳保活。
 */
export async function handleChannelMonitorStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const monitor = await getRealtimeMonitor();
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/monitor/stream SSE 连接建立', {
    url: req.url,
    timestamp: Date.now(),
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // flushHeaders 确保浏览器 EventSource onopen 立即触发（不必等首个心跳）
  res.flushHeaders();

  // 初始快照
  try {
    const snapshotChannels = monitor.getStatusAll();
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        channels: snapshotChannels,
        ts: Date.now(),
      })}\n\n`
    );
    logger.info('[TRACE] GET /v1/channels/monitor/stream 初始快照已推送', {
      channelCount: snapshotChannels.length,
    });
  } catch {
    // 客户端连接即断开，直接放弃
    logger.warning(
      '[TRACE] GET /v1/channels/monitor/stream 初始快照写入失败（客户端已断开）'
    );
    return;
  }

  const unsubscribe = monitor.subscribeChannelEvents((event) => {
    try {
      res.write(
        `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`
      );
      logger.debug('[TRACE] 渠道监控 SSE 事件已推送', {
        type: event.type,
        channelId: event.channelId,
      });
    } catch {
      logger.warning('[TRACE] 渠道监控 SSE 事件推送失败，取消订阅', {
        type: event.type,
      });
      unsubscribe();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
      logger.debug('渠道监控 SSE 心跳已发送');
    } catch {
      // 写失败由 req close 统一清理
      logger.warn('渠道监控 SSE 心跳发送失败，等待 close 清理');
    }
  }, 15000);
  heartbeat.unref?.();

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    logger.info('[TRACE] GET /v1/channels/monitor/stream SSE 客户端已断开', {
      elapsedMs: Date.now() - t0,
    });
  });
}

/**
 * 入站事件流（入站监视 G4，2026-11-21）
 * GET /v1/channels/inbound/stream
 *
 * - 连接即推 `event: snapshot`（最近 20 条链路**元数据**）
 * - 之后按 `begin` / `stage` / `finish` 增量推 `event: trace`
 * - 15s 心跳保活；断开即退订（对齐 `/monitor/stream` 的写法）
 *
 * ⚠️ 隐私边界：帧内**不含消息正文**（`contentPreview` 恒为空串），
 * 只含 traceId / channel / messageId / status / stages / 耗时。
 */
export async function handleChannelInboundStream(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/inbound/stream SSE 连接建立', {
    url: req.url,
    timestamp: Date.now(),
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  try {
    const snapshot = messageTraceBuffer
      .recent(20)
      .map((trace) => ({ ...trace, contentPreview: '' }));
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        traces: snapshot,
        ts: Date.now(),
      })}\n\n`
    );
    logger.info('[TRACE] GET /v1/channels/inbound/stream 初始快照已推送', {
      traceCount: snapshot.length,
    });
  } catch {
    // 客户端连接即断开，直接放弃
    logger.warning(
      '[TRACE] GET /v1/channels/inbound/stream 初始快照写入失败（客户端已断开）'
    );
    return;
  }

  const unsubscribe = messageTraceBuffer.subscribe((event) => {
    try {
      res.write(`event: trace\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      logger.warning('[TRACE] 入站 SSE 事件推送失败，取消订阅', {
        kind: event.kind,
        traceId: event.trace.traceId,
      });
      unsubscribe();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      // 写失败由 req close 统一清理
      logger.warn('入站 SSE 心跳发送失败，等待 close 清理');
    }
  }, 15000);
  heartbeat.unref?.();

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
    logger.info('[TRACE] GET /v1/channels/inbound/stream SSE 客户端已断开', {
      elapsedMs: Date.now() - t0,
    });
  });
}

/**
 * 强制重连兜底（对齐 llama.cpp forceKill 模式：断开 → 释放 → 重连 → 探测验证）
 * POST /v1/channels/monitor/force-reconnect  body: { channelId }
 */
export async function handleChannelMonitorForceReconnect(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  try {
    const body = JSON.parse(await readRequestBody(req));
    const channelId = String(body?.channelId ?? '');
    if (!channelId) {
      logger.warning(
        '[TRACE] POST /v1/channels/monitor/force-reconnect 缺少 channelId',
        {
          body,
        }
      );
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'channelId is required' } }));
      return;
    }

    logger.info('[TRACE] POST /v1/channels/monitor/force-reconnect 请求开始', {
      channelId,
    });
    const monitor = await getRealtimeMonitor();
    const result = await monitor.forceReconnect(channelId);
    logger.info('[TRACE] POST /v1/channels/monitor/force-reconnect 执行完成', {
      channelId,
      recovered: result.recovered,
      error: result.error ?? null,
      elapsedMs: Date.now() - t0,
    });

    res.writeHead(
      result.recovered ? 200 : result.error === 'Channel not found' ? 404 : 502,
      { 'Content-Type': 'application/json' }
    );
    res.end(JSON.stringify({ channelId, ...result }));
  } catch (err) {
    logger.warning(
      '[TRACE] POST /v1/channels/monitor/force-reconnect 执行异常',
      {
        error: String(err),
        stack: err instanceof Error ? err.stack : undefined,
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 最近消息链路列表（方案 A：消息级全链路追踪）
 * GET /v1/channels/messages/trace?limit=50&channel=qq
 */
export async function handleChannelMessageTraces(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 50, 1),
      200
    );
    const channel = parsed.searchParams.get('channel') || undefined;
    const traces = messageTraceBuffer.recent(limit, channel);
    logger.info('[TRACE] GET /v1/channels/messages/trace 查询成功', {
      count: traces.length,
      channel: channel ?? 'all',
      bufferSize: messageTraceBuffer.size,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        traces,
        total: messageTraceBuffer.size,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/messages/trace 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 历史消息链路（入站监视 G2，2026-11-21）
 * GET /v1/channels/messages/trace/history?channel&status&from&to&limit&cursor
 *
 * - 只返回**终态**行（ok / fail / rejected）；`inflight` 只在内存缓冲里，不进历史
 * - `from` / `to` 为 epoch ms（含边界）；`cursor` 为 `${startedAtMs}:${traceId}`
 * - 数据源：`channel_message_traces`（7 天 / 5000 行保留，见方案 §5.2）
 */
export async function handleChannelMessageTraceHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace/history 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const invalid: string[] = [];
    const parseTs = (name: 'from' | 'to'): number | undefined => {
      const raw = parsed.searchParams.get(name);
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        invalid.push(name);
        return undefined;
      }
      return value;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');

    const rawStatus = parsed.searchParams.get('status');
    const status =
      rawStatus === 'ok' || rawStatus === 'fail' || rawStatus === 'rejected'
        ? rawStatus
        : undefined;
    if (rawStatus && !status) invalid.push('status');

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 100, 1),
      500
    );
    const page = await getMessageTraceStore().history({
      channel: parsed.searchParams.get('channel') || undefined,
      status,
      fromMs,
      toMs,
      limit,
      cursor: parsed.searchParams.get('cursor') || undefined,
    });
    logger.info('[TRACE] GET /v1/channels/messages/trace/history 查询成功', {
      count: page.traces.length,
      total: page.total,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...page, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning('[TRACE] GET /v1/channels/messages/trace/history 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 历史出站投递轨迹（出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/trace/history?channel&status&from&to&limit&cursor
 *
 * - 只返回**终态**行（success / failed）
 * - `from` / `to` 为 epoch ms（含边界）；`cursor` 为 `${startedAtMs}:${deliveryId}`
 * - 数据源：`channel_delivery_traces`（7 天 / 5000 行保留）
 */
export async function handleChannelDeliveryTraceHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/trace/history 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const invalid: string[] = [];
    const parseTs = (name: 'from' | 'to'): number | undefined => {
      const raw = parsed.searchParams.get(name);
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        invalid.push(name);
        return undefined;
      }
      return value;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');

    const rawStatus = parsed.searchParams.get('status');
    const status =
      rawStatus === DELIVERY_TRACE_STATUS.success ||
      rawStatus === DELIVERY_TRACE_STATUS.failed
        ? (rawStatus as DeliveryTraceStatus)
        : undefined;
    if (rawStatus && !status) invalid.push('status');

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 100, 1),
      500
    );
    const page = await getDeliveryTraceStore().history({
      channel: parsed.searchParams.get('channel') || undefined,
      status,
      fromMs,
      toMs,
      limit,
      cursor: parsed.searchParams.get('cursor') || undefined,
    });
    logger.info(
      '[DELIVERY] GET /v1/channels/deliveries/trace/history 查询成功',
      {
        count: page.traces.length,
        total: page.total,
        elapsedMs: Date.now() - t0,
      }
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...page, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning(
      '[DELIVERY] GET /v1/channels/deliveries/trace/history 查询失败',
      {
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 出站失败死信列表（出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/deadletters?channel&from&to&limit
 *
 * - 数据源：`channel_delivery_deadletter`（与轨迹同 `delivery_id`，便于关联排查）
 */
export async function handleChannelDeliveryDeadLetters(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/deadletters 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const invalid: string[] = [];
    const parseTs = (name: 'from' | 'to'): number | undefined => {
      const raw = parsed.searchParams.get(name);
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        invalid.push(name);
        return undefined;
      }
      return value;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const limit = Math.min(
      Math.max(Number(parsed.searchParams.get('limit')) || 100, 1),
      500
    );
    const deadLetters = await getDeliveryTraceStore().deadLetters({
      channel: parsed.searchParams.get('channel') || undefined,
      fromMs,
      toMs,
      limit,
    });
    logger.info('[DELIVERY] GET /v1/channels/deliveries/deadletters 查询成功', {
      count: deadLetters.length,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        deadLetters,
        total: deadLetters.length,
        updatedAt: Date.now(),
      })
    );
  } catch (err) {
    logger.warning(
      '[DELIVERY] GET /v1/channels/deliveries/deadletters 查询失败',
      {
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}

/**
 * 出站统计（按渠道聚合，只读；出站监视 P2，2026-12-09）
 * GET /v1/channels/deliveries/stats?channel&from&to
 *
 * 返回各渠道 `total/success/failed/failureRate/avgDurationMs/lastFailureAtMs/deadLetters`，
 * 供告警阈值校准与运维报表使用。
 */
export async function handleChannelDeliveryStats(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const t0 = Date.now();
  logger.info('[DELIVERY] GET /v1/channels/deliveries/stats 请求开始', {
    url: req.url,
  });
  try {
    const parsed = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const invalid: string[] = [];
    const parseTs = (name: 'from' | 'to'): number | undefined => {
      const raw = parsed.searchParams.get(name);
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        invalid.push(name);
        return undefined;
      }
      return value;
    };
    const fromMs = parseTs('from');
    const toMs = parseTs('to');

    if (invalid.length > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `invalid query params: ${invalid.join(',')}` },
        })
      );
      return;
    }

    const stats = await getDeliveryTraceStore().stats({
      channel: parsed.searchParams.get('channel') || undefined,
      fromMs,
      toMs,
    });
    logger.info('[DELIVERY] GET /v1/channels/deliveries/stats 查询成功', {
      channelCount: stats.channels.length,
      total: stats.total,
      failed: stats.failed,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...stats, updatedAt: Date.now() }));
  } catch (err) {
    logger.warning('[DELIVERY] GET /v1/channels/deliveries/stats 查询失败', {
      error: String(err),
      elapsedMs: Date.now() - t0,
    });
    sendError(res, err);
  }
}

/**
 * 单条消息全链路详情（方案 A）
 * GET /v1/channels/messages/trace/:traceId
 */
export async function handleChannelMessageTrace(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  traceId: string
): Promise<void> {
  const t0 = Date.now();
  logger.info('[TRACE] GET /v1/channels/messages/trace/:traceId 请求开始', {
    traceId,
  });
  try {
    const trace = messageTraceBuffer.get(traceId);
    if (!trace) {
      logger.warning(
        '[TRACE] GET /v1/channels/messages/trace/:traceId 未找到（可能已淘汰）',
        { traceId }
      );
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'trace not found (may have been evicted)' },
        })
      );
      return;
    }
    logger.info('[TRACE] GET /v1/channels/messages/trace/:traceId 查询成功', {
      traceId,
      stageCount: trace.stages.length,
      status: trace.status,
      elapsedMs: Date.now() - t0,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(trace));
  } catch (err) {
    logger.warning(
      '[TRACE] GET /v1/channels/messages/trace/:traceId 查询失败',
      {
        traceId,
        error: String(err),
        elapsedMs: Date.now() - t0,
      }
    );
    sendError(res, err);
  }
}
