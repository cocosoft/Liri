/**
 * ChannelSecretStore 渠道密钥存储
 *
 * 数出同源：所有渠道凭据统一经由 channelRegistry 持久化到 app.db
 * 的 channel_configs 表。DB 无凭据时回退到 `LIRI_CHANNEL_<TYPE>_<FIELD>`
 * 环境变量（P1-2），保证纯 .env 部署可用。
 *
 * @example
 * ```typescript
 * // 读取 QQ 凭据
 * const creds = ChannelSecretStore.get('qq');
 * // => { appId: 'xxx', clientSecret: 'xxx' }
 *
 * // 写入 QQ 凭据（立即持久化到 DB）
 * ChannelSecretStore.set('qq', { appId: 'xxx', clientSecret: 'xxx' });
 * ```
 */

// 2026-08-06（P0-4）：凭据加密（敏感字段落库前加密，读取时解密）
import {
  encryptOptions,
  decryptOptions,
  decryptOptionsTolerant,
} from './encryption';
// 多租户 P3：身份感知（env 回退只允许本地身份，租户不得继承宿主机凭据）
import { currentOwnerKey } from '@openliri/kernel/identity/requestScope';
import { configManager } from '@openliri/infra/config';

/**
 * ChannelRegistry 最小接口（避免 import type 被 madge 视作循环依赖）
 */
interface _ChannelRegistry {
  getConfig(
    name: string
  ): { options?: Record<string, unknown>; type?: string } | undefined;
  updateConfig(
    name: string,
    changes: { options?: Record<string, unknown>; clearOptions?: boolean }
  ): boolean;
  getAllConfigs(): Array<{ type: string; options?: Record<string, unknown> }>;
}

/**
 * 模块级 channelRegistry 引用（延迟初始化）
 * 避免 ChannelSecretStore ↔ ChannelRegistry 循环依赖
 */
let _registry: _ChannelRegistry | null = null;

/** 设置 channelRegistry 引用（由启动代码在初始化时调用） */
export function initRegistry(registry: _ChannelRegistry): void {
  _registry = registry;
}

/** 获取 channelRegistry 引用 */
function getRegistry(): _ChannelRegistry {
  if (!_registry) {
    throw new Error(
      'ChannelSecretStore: channelRegistry 未初始化，请先调用 initRegistry()'
    );
  }
  return _registry;
}

/** SCREAMING_SNAKE_CASE → camelCase（BOT_TOKEN → botToken） */
function toCamelCase(snake: string): string {
  return snake
    .toLowerCase()
    .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * P1-2：从环境变量读取渠道凭据回退源
 * DEEP-2：同时识别标准社区命名（如 TELEGRAM_BOT_TOKEN），避免需要重复配置。
 * 运行顺序：`LIRI_CHANNEL_<TYPE>_<FIELD>` 前缀 → 标准 env 变量名 → 兜底全量扫描
 */
function getEnvCredentials(channelId: string): Record<string, unknown> {
  const prefix = `LIRI_CHANNEL_${channelId.toUpperCase()}_`;
  const result: Record<string, unknown> = {};
  const env = configManager.envSnapshot();

  // 1. 优先读取 LIRI_CHANNEL_ 前缀格式
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(prefix) && value) {
      result[toCamelCase(key.slice(prefix.length))] = value;
    }
  }

  // 2. DEEP-2：渠道→标准 env 变量名映射（对齐 setupChannels 的启用判定）
  const standardEnvVars = getStandardEnvVarMap(channelId);
  for (const [fieldKey, envVarName] of Object.entries(standardEnvVars)) {
    const envValue = env[envVarName];
    if (!result[fieldKey] && envValue) {
      result[fieldKey] = envValue;
    }
  }

  return result;
}

/**
 * 渠道标准环境变量名映射表
 * DEEP-2：与 setupChannels.ts 的 channelCandidates 启用判定保持一致
 */
function getStandardEnvVarMap(channelId: string): Record<string, string> {
  const maps: Record<string, Record<string, string>> = {
    telegram: { botToken: 'TELEGRAM_BOT_TOKEN' },
    discord: { botToken: 'DISCORD_TOKEN' },
    qq: { appId: 'QQ_APP_ID', appSecret: 'QQ_APP_SECRET' },
    dingtalk: { appKey: 'DINGTALK_APP_KEY', appSecret: 'DINGTALK_APP_SECRET' },
    feishu: { appId: 'FEISHU_APP_ID', appSecret: 'FEISHU_APP_SECRET' },
    wechat: { webhookUrl: 'WECHAT_BOT_HTTP_URL' },
    slack: {
      botToken: 'SLACK_BOT_TOKEN',
      signingSecret: 'SLACK_SIGNING_SECRET',
    },
    line: {
      channelAccessToken: 'LINE_CHANNEL_ACCESS_TOKEN',
      channelSecret: 'LINE_CHANNEL_SECRET',
    },
    irc: { server: 'IRC_SERVER', nick: 'IRC_NICK' },
    nostr: { privateKey: 'NOSTR_PRIVATE_KEY', relays: 'NOSTR_RELAYS' },
    email: { host: 'EMAIL_HOST', user: 'EMAIL_USER' },
    sms: { fromNumber: 'SMS_FROM_NUMBER' },
    webhook: { listenPort: 'WEBHOOK_LISTEN_PORT' },
    wecom: {
      corpId: 'WECOM_CORP_ID',
      corpSecret: 'WECOM_CORP_SECRET',
      agentId: 'WECOM_AGENT_ID',
    },
    googlechat: { serviceAccount: 'GOOGLECHAT_SERVICE_ACCOUNT' },
    msteams: { botId: 'MSTEAMS_BOT_ID', botPassword: 'MSTEAMS_BOT_PASSWORD' },
    zalo: { appId: 'ZALO_APP_ID', appSecret: 'ZALO_APP_SECRET' },
    yuanbao: { appId: 'YUANBAO_APP_ID', appKey: 'YUANBAO_APP_KEY' },
    whatsapp: {
      phoneNumberId: 'WHATSAPP_PHONE_NUMBER_ID',
      accessToken: 'WHATSAPP_ACCESS_TOKEN',
    },
    signal: { account: 'SIGNAL_ACCOUNT' },
    matrix: {
      homeserverUrl: 'MATRIX_HOMESERVER_URL',
      accessToken: 'MATRIX_ACCESS_TOKEN',
    },
    facebook: { pageAccessToken: 'FACEBOOK_PAGE_ACCESS_TOKEN' },
    twitter: {
      apiKey: 'TWITTER_API_KEY',
      apiSecretKey: 'TWITTER_API_SECRET_KEY',
    },
    mattermost: { url: 'MATTERMOST_URL', token: 'MATTERMOST_TOKEN' },
    bluebubbles: { url: 'BLUEBUBBLES_URL', password: 'BLUEBUBBLES_PASSWORD' },
  };
  return maps[channelId] || {};
}

/**
 * ChannelSecretStore — 统一渠道凭据存储
 *
 * 单例模式，通过 ChannelSecretStore.getInstance() 获取实例。
 * 所有读写操作都经过此组件，确保数出同源。
 */
export class ChannelSecretStore {
  private static instance: ChannelSecretStore;

  private constructor() {}

  /**
   * 获取单例实例
   */
  static getInstance(): ChannelSecretStore {
    if (!ChannelSecretStore.instance) {
      ChannelSecretStore.instance = new ChannelSecretStore();
    }
    return ChannelSecretStore.instance;
  }

  /**
   * 获取指定渠道的凭据
   *
   * 数出同源：DB 持久化配置优先；DB 无凭据时回退到
   * `LIRI_CHANNEL_<TYPE>_<FIELD>` 环境变量（P1-2），杜绝纯 .env 部署"注册成功但连不上"。
   * 2026-08-06（P0-4）：敏感字段密文落库，读取时解密返回。
   *
   * @param channelId 渠道 ID（如 'qq', 'telegram'）
   * @returns 凭据对象，可能为空对象
   */
  get(channelId: string): Record<string, unknown> {
    const config = getRegistry().getConfig(channelId);
    if (config?.options && Object.keys(config.options).length > 0) {
      return decryptOptions({ ...config.options });
    }
    // 多租户 P3：env 是**宿主机**凭据 ⇒ 只有本地身份可回退；
    // 租户身份读不到自己的配置就是"没有凭据"，绝不继承宿主机 token。
    if (currentOwnerKey() !== undefined) return {};
    // P1-2：DB 无凭据 → env 回退
    return getEnvCredentials(channelId);
  }

  /**
   * 回显用凭据读取（**容错**）：坏密文字段被跳过并回报字段名
   *
   * 与 `get()` 的分工（2026-10-22，前端巡检 BUG-01）：
   * - `get()` 供**实际建立连接**使用，解密失败必须 fail-closed（绝不把坏凭据当空串发请求）；
   * - 本方法供**列表 / 回显**使用，单条密文损坏不得拖垮整页（`GET /v1/channels` 曾整表 500）。
   *
   * @returns credentials 可读字段（坏字段不出现）；unreadableFields 需用户重填的字段名
   */
  getForDisplay(channelId: string): {
    credentials: Record<string, unknown>;
    unreadableFields: string[];
  } {
    const config = getRegistry().getConfig(channelId);
    if (config?.options && Object.keys(config.options).length > 0) {
      const { values, failedFields } = decryptOptionsTolerant({
        ...config.options,
      });
      return { credentials: values, unreadableFields: failedFields };
    }
    // 多租户 P3：env 是**宿主机**凭据 ⇒ 只有本地身份可回退
    if (currentOwnerKey() !== undefined) {
      return { credentials: {}, unreadableFields: [] };
    }
    return { credentials: getEnvCredentials(channelId), unreadableFields: [] };
  }

  /**
   * 保存指定渠道的凭据（敏感字段加密后持久化到 DB）
   * BUG-2/BUG-7：使用替换语义（clearOptions=true），确保前端清空字段后旧值不再保留
   *
   * @param channelId 渠道 ID
   * @param credentials 凭据对象
   */
  set(channelId: string, credentials: Record<string, unknown>): void {
    getRegistry().updateConfig(channelId, {
      options: encryptOptions(credentials),
      clearOptions: true,
    });
  }

  /**
   * 删除指定渠道的凭据（从 DB 中清除）
   * BUG-2/BUG-7：使用替换语义（clearOptions=true），确保空对象真正清空旧字段
   *
   * @param channelId 渠道 ID
   */
  delete(channelId: string): void {
    getRegistry().updateConfig(channelId, {
      options: {},
      clearOptions: true,
    });
  }

  /**
   * 获取所有渠道的凭据概览（脱敏处理）
   * 用于仪表盘展示或调试
   *
   * 2026-10-22（前端巡检 BUG-01）：逐渠道 / 逐字段容错 —— 坏密文只丢该字段，
   * 不再让整批调用抛错（原实现一条坏密文 ⇒ 所有渠道概览不可用）。
   */
  getAllSanitized(): Record<string, Record<string, unknown>> {
    const configs = getRegistry().getAllConfigs();
    const result: Record<string, Record<string, unknown>> = {};

    for (const config of configs) {
      if (config.options && Object.keys(config.options).length > 0) {
        // 2026-08-06（P0-4）：先解密（密文脱敏会误伤），再对明文脱敏
        const { values: decrypted } = decryptOptionsTolerant({
          ...config.options,
        });
        const sanitized: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(decrypted)) {
          if (typeof value === 'string' && value.length > 4) {
            sanitized[key] = value.slice(0, 2) + '****' + value.slice(-2);
          } else {
            sanitized[key] = value;
          }
        }
        result[config.type] = sanitized;
      }
    }

    return result;
  }
}
