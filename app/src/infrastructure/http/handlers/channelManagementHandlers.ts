/**
 * 通道管理/绑定 HTTP 处理器与辅助（P2 切片 54 / issue #1809 自 channel-handlers.ts 抽出）
 */
import type http from 'http';
import { sendApiError, sendError, readRequestBody } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { resolveChannelDmPolicy } from '@modules/channels';
import {
  describeChannelUnavailable,
  getChannelCatalogEntry,
  isChannelDroppedByBuild,
} from '@modules/channels/ChannelCatalog';
import type { IChannelPlugin } from '@modules/channels/types/IChannel';
import type { PreChatHook } from '@modules/channels/routing/messageRouterContract';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('infrastructure:http:handlers:channel-handlers');

export async function getDecryptedOptions(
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
export async function getDisplayOptions(channelId: string): Promise<{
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
 * - 守卫与统计实现见 `@openliri/auto-reply`（`packages/auto-reply/src/auto-reply/preChatAutoReply.ts`；经服务层端口取用引擎，channels 包不 import app，D2）；
 * - v1 仅 DM、bot/自身过滤、发送者冷却、每分钟上限均在钩子内判定；
 * - 取用失败 ⇒ 返回 `undefined` 并留痕：自动回复是增强能力，**不得**阻断入站（D4 fail-open）。
 */
export async function getPreChatAutoReplyHook(): Promise<
  PreChatHook | undefined
> {
  try {
    // A6-2a：业务实现已迁入 `@openliri/auto-reply` 包，此处只懒加载包入口。
    const { initPreChatAutoReplyHook } = await import('@openliri/auto-reply');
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
    let parsedToggle: unknown;
    try {
      parsedToggle = JSON.parse(body || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }
    if (
      !parsedToggle ||
      typeof parsedToggle !== 'object' ||
      Array.isArray(parsedToggle)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'JSON body must be an object' } })
      );
      return;
    }
    const { enabled } = parsedToggle as { enabled?: boolean };
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'enabled must be a boolean' } })
      );
      return;
    }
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
        sendApiError(res, {
          status: failure.status,
          // 机器码沿用 `describeChannelToggleFailure` 的既有取值（不在本批改契约值，只收敛信封）
          code: failure.code,
          message: failure.message,
          details: { id: channelId },
        });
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
        // 2026-12-12（P2 收尾）：5xx 也走唯一构造点 ⇒ 进统一形态；业务位（id/enabled）
        // 移入 details（客户端走 `httpLegacy` 抛错分支，从不读这两个字段）。
        sendApiError(res, {
          status: 502,
          code: 'channel_connect_failed',
          message: `通道 ${channelId} 连接失败，已回滚为禁用；请检查配置后重试`,
          details: { id: channelId, enabled: false },
        });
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
    let parsedBody: unknown;
    try {
      parsedBody = body.trim() ? JSON.parse(body) : {};
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }));
      return;
    }
    if (
      !parsedBody ||
      typeof parsedBody !== 'object' ||
      Array.isArray(parsedBody)
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'JSON body must be an object' } })
      );
      return;
    }
    const { enabled, name, config } = parsedBody as {
      enabled?: boolean;
      name?: string;
      config?: unknown;
    };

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
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '配置应用失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

// ========== Channel Registration Helpers ==========

/**
 * 尝试动态注册未注册的通道（前端提供凭据时自动注册）
 */
export async function tryDynamicRegister(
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
export function bindInboundHandler(
  channelType: string,
  plugin: IChannelPlugin
): void {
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
          policy: resolveChannelDmPolicy(plugin),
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
