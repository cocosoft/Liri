/**
 * Onboard 目录与预设数据（P3-3 #1824/#1829 自 Onboard.ts 抽出）
 */
import {
  OPENAI_API_V1_BASE_URL,
  ANTHROPIC_API_V1_BASE_URL,
  DEEPSEEK_API_V1_BASE_URL,
  OPENAI_PLATFORM_URL,
  ANTHROPIC_CONSOLE_URL,
} from '@openliri/kernel';
import {
  detectUnifiedProviders,
  detectLocalModelServices,
  ensureLocalModelProviderRegistered,
  type DetectedLocalService,
} from '@modules/ai';
import {
  WECOM_VENDOR_SITE_URL,
  YUANBAO_VENDOR_SITE_URL,
  MATRIX_SITE_URL,
  DINGTALK_SITE_URL,
  DISCORD_SITE_URL,
  FEISHU_SITE_URL,
  NOSTR_SITE_URL,
  QQ_SITE_URL,
  SIGNAL_SITE_URL,
} from '@modules/channels';
import { getRuntimeConfig } from '@openliri/infra/config';

export const CHANNEL_INFO: Record<
  string,
  {
    name: string;
    signupUrl: string;
    envVars: { key: string; label: string }[];
    channelType: string;
  }
> = {
  qq: {
    name: 'QQ Bot',
    signupUrl: `${QQ_SITE_URL}/`,
    envVars: [
      { key: 'QQ_APP_ID', label: 'QQ Bot AppID' },
      { key: 'QQ_APP_SECRET', label: 'QQ Bot AppSecret' },
    ],
    channelType: 'qq',
  },
  telegram: {
    name: 'Telegram',
    signupUrl: 'https://t.me/BotFather',
    envVars: [{ key: 'TELEGRAM_BOT_TOKEN', label: 'Bot Token' }],
    channelType: 'telegram',
  },
  dingtalk: {
    name: '钉钉',
    signupUrl: `${DINGTALK_SITE_URL}/`,
    envVars: [
      { key: 'DINGTALK_APP_KEY', label: 'App Key' },
      { key: 'DINGTALK_APP_SECRET', label: 'App Secret' },
    ],
    channelType: 'dingtalk',
  },
  feishu: {
    name: '飞书',
    signupUrl: `${FEISHU_SITE_URL}/`,
    envVars: [
      { key: 'FEISHU_APP_ID', label: 'App ID' },
      { key: 'FEISHU_APP_SECRET', label: 'App Secret' },
    ],
    channelType: 'feishu',
  },
  wechat: {
    name: '微信公众号',
    signupUrl: 'https://mp.weixin.qq.com/',
    envVars: [
      { key: 'WECHAT_APP_ID', label: 'App ID' },
      { key: 'WECHAT_APP_SECRET', label: 'App Secret' },
    ],
    channelType: 'wechat',
  },
  wecom: {
    name: '企业微信',
    signupUrl: WECOM_VENDOR_SITE_URL,
    envVars: [
      { key: 'WECOM_CORP_ID', label: '企业 ID (corpId)' },
      { key: 'WECOM_CORP_SECRET', label: '企业密钥 (corpSecret)' },
      { key: 'WECOM_AGENT_ID', label: '应用 AgentId' },
    ],
    channelType: 'wecom',
  },
  discord: {
    name: 'Discord',
    signupUrl: `${DISCORD_SITE_URL}/developers/applications`,
    envVars: [{ key: 'DISCORD_TOKEN', label: 'Bot Token' }],
    channelType: 'discord',
  },
  slack: {
    name: 'Slack',
    signupUrl: 'https://api.slack.com/apps',
    envVars: [
      { key: 'SLACK_BOT_TOKEN', label: 'Bot Token' },
      { key: 'SLACK_SIGNING_SECRET', label: 'Signing Secret' },
    ],
    channelType: 'slack',
  },
  line: {
    name: 'LINE',
    signupUrl: 'https://developers.line.biz/console/',
    envVars: [
      { key: 'LINE_CHANNEL_ACCESS_TOKEN', label: 'Channel Access Token' },
      { key: 'LINE_CHANNEL_SECRET', label: 'Channel Secret' },
    ],
    channelType: 'line',
  },
  irc: {
    name: 'IRC',
    signupUrl: '',
    envVars: [
      { key: 'IRC_SERVER', label: 'IRC Server' },
      { key: 'IRC_NICK', label: 'Nickname' },
    ],
    channelType: 'irc',
  },
  nostr: {
    name: 'Nostr',
    signupUrl: `${NOSTR_SITE_URL}/`,
    envVars: [
      { key: 'NOSTR_PRIVATE_KEY', label: 'Private Key (nsec)' },
      { key: 'NOSTR_RELAYS', label: 'Relay URLs (逗号分隔)' },
    ],
    channelType: 'nostr',
  },
  email: {
    name: 'Email',
    signupUrl: '',
    envVars: [
      { key: 'EMAIL_HOST', label: 'SMTP Host' },
      { key: 'EMAIL_USER', label: 'SMTP Username' },
      { key: 'EMAIL_PASS', label: 'SMTP Password' },
    ],
    channelType: 'email',
  },
  sms: {
    name: 'SMS',
    signupUrl: '',
    envVars: [{ key: 'SMS_FROM_NUMBER', label: 'Sender Phone Number' }],
    channelType: 'sms',
  },
  webhook: {
    name: 'Webhook',
    signupUrl: '',
    envVars: [{ key: 'WEBHOOK_LISTEN_PORT', label: 'Webhook Listen Port' }],
    channelType: 'webhook',
  },
  googlechat: {
    name: 'Google Chat',
    signupUrl: 'https://developers.google.com/chat',
    envVars: [
      { key: 'GOOGLECHAT_SERVICE_ACCOUNT', label: 'Service Account Key' },
    ],
    channelType: 'googlechat',
  },
  msteams: {
    name: 'Microsoft Teams',
    signupUrl: 'https://dev.teams.microsoft.com/',
    envVars: [
      { key: 'MSTEAMS_BOT_ID', label: 'Bot ID' },
      { key: 'MSTEAMS_BOT_PASSWORD', label: 'Bot Password' },
    ],
    channelType: 'msteams',
  },
  zalo: {
    name: 'Zalo',
    signupUrl: 'https://developers.zalo.me/',
    envVars: [
      { key: 'ZALO_APP_ID', label: 'App ID' },
      { key: 'ZALO_APP_SECRET', label: 'App Secret' },
    ],
    channelType: 'zalo',
  },
  yuanbao: {
    name: '元宝',
    signupUrl: YUANBAO_VENDOR_SITE_URL,
    envVars: [
      { key: 'YUANBAO_APP_ID', label: 'App ID' },
      { key: 'YUANBAO_APP_KEY', label: 'App Key' },
    ],
    channelType: 'yuanbao',
  },
  whatsapp: {
    name: 'WhatsApp',
    signupUrl: 'https://developers.facebook.com/docs/whatsapp',
    envVars: [
      { key: 'WHATSAPP_PHONE_NUMBER_ID', label: 'Phone Number ID' },
      { key: 'WHATSAPP_ACCESS_TOKEN', label: 'Access Token' },
    ],
    channelType: 'whatsapp',
  },
  signal: {
    name: 'Signal',
    signupUrl: `${SIGNAL_SITE_URL}/download/`,
    envVars: [{ key: 'SIGNAL_ACCOUNT', label: 'Signal Account' }],
    channelType: 'signal',
  },
  matrix: {
    name: 'Matrix',
    signupUrl: `${MATRIX_SITE_URL}/`,
    envVars: [
      { key: 'MATRIX_HOMESERVER_URL', label: 'Homeserver URL' },
      { key: 'MATRIX_ACCESS_TOKEN', label: 'Access Token' },
    ],
    channelType: 'matrix',
  },
  facebook: {
    name: 'Facebook Messenger',
    signupUrl: 'https://developers.facebook.com/docs/messenger-platform',
    envVars: [
      { key: 'FACEBOOK_PAGE_ACCESS_TOKEN', label: 'Page Access Token' },
    ],
    channelType: 'facebook',
  },
  twitter: {
    name: 'Twitter',
    signupUrl: 'https://developer.twitter.com/',
    envVars: [
      { key: 'TWITTER_API_KEY', label: 'API Key' },
      { key: 'TWITTER_API_SECRET_KEY', label: 'API Secret Key' },
    ],
    channelType: 'twitter',
  },
  claude: {
    name: 'Claude',
    signupUrl: `${ANTHROPIC_CONSOLE_URL}/`,
    envVars: [{ key: 'CHANNEL_CLAUDE_API_KEY', label: 'API Key' }],
    channelType: 'claude',
  },
};

export const PROVIDER_INFO: Record<
  string,
  {
    name: string;
    signupUrl: string;
    hasFreeTier: boolean;
    freeQuota: string;
    price: string;
    envKey: string;
  }
> = {
  deepseek: {
    name: 'DeepSeek',
    signupUrl: 'https://platform.deepseek.com/api_keys',
    hasFreeTier: true,
    freeQuota: '500万 tokens（约数百次对话）',
    price: '¥0.5/百万输入 tokens',
    envKey: 'DEEPSEEK_API_KEY',
  },
  anthropic: {
    name: 'Claude (Anthropic)',
    signupUrl: `${ANTHROPIC_CONSOLE_URL}/`,
    hasFreeTier: false,
    freeQuota: '',
    price: '$3/百万输入 tokens',
    envKey: 'ANTHROPIC_API_KEY',
  },
  openai: {
    name: 'OpenAI (GPT)',
    signupUrl: `${OPENAI_PLATFORM_URL}/api-keys`,
    hasFreeTier: true,
    freeQuota: '$5 免费额度（新用户）',
    price: '$2.5/百万输入 tokens',
    envKey: 'OPENAI_API_KEY',
  },
};

/** .env 文件路径 —— 用户级 `~/.pyapp/.env`（安装目录可能只读，不落盘到包内） */

export type ProviderInfo = (typeof PROVIDER_INFO)[string];

export function resolveRecommendedProvider(): string {
  const explicit = getRuntimeConfig<string>('onboarding.recommendedProvider');
  if (explicit && PROVIDER_INFO[explicit]) return explicit;
  for (const p of detectUnifiedProviders()) {
    if (PROVIDER_INFO[p.name]) return p.name;
  }
  return '';
}
