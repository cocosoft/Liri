/**
 * Onboard 低层交互/模型配置辅助（P3-3 #1824/#1829 自 Onboard.ts 抽出）
 */
import { existsSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { resolveUserEnvPath } from '@openliri/infra/environment';
import {
  OPENAI_API_V1_BASE_URL,
  ANTHROPIC_API_V1_BASE_URL,
  DEEPSEEK_API_V1_BASE_URL,
  OPENAI_PLATFORM_URL,
  ANTHROPIC_CONSOLE_URL,
} from '@openliri/kernel';
import {
  configManager,
  getConfig,
  setConfigValue,
} from '@openliri/infra/config';
import {
  writeSoulMd,
  readSoulMd,
} from '@openliri/service/services/soul/SoulReader';
import {
  writeUserMd,
  readUserMd,
} from '@openliri/service/services/soul/UserReader';
import {
  detectUnifiedProviders,
  detectLocalModelServices,
  ensureLocalModelProviderRegistered,
  type DetectedLocalService,
} from '@modules/ai';
import {
  OnboardHintKey,
  showHintIfNeeded,
  HINT_SOUL_CUSTOMIZATION,
  HINT_CHANNEL_SETUP,
  PDCA_EXPLICIT_ENTRY,
  resetAllHints,
  getHintStats,
} from './OnboardHints';
import { getLogger } from '@openliri/infra/monitoring';
import {
  CHANNEL_INFO,
  PROVIDER_INFO,
  resolveRecommendedProvider,
} from './onboardCatalog';

const logger = getLogger('Onboard');

export function getEnvPath(): string {
  return resolveUserEnvPath();
}

/**
 * 将 API 密钥写入 .env 文件
 */
export function writeKeyToEnv(envKey: string, apiKey: string): boolean {
  try {
    const envPath = getEnvPath();
    let content = '';

    if (existsSync(envPath)) {
      content = readFileSync(envPath, 'utf-8');
    }

    const lines = content.split('\n');
    const keyPattern = new RegExp(`^${envKey}=`);
    let found = false;

    const newLines = lines.map((line) => {
      if (keyPattern.test(line.trim())) {
        found = true;
        return `${envKey}=${apiKey}`;
      }
      return line;
    });

    if (!found) {
      newLines.push(`${envKey}=${apiKey}`);
    }

    mkdirSync(dirname(envPath), { recursive: true });
    writeFileSync(envPath, newLines.join('\n'), 'utf-8');
    configManager.setEnv(envKey, apiKey);
    return true;
  } catch (e) {
    logger.warn('写入 .env 文件失败', { error: String(e) });
    return false;
  }
}

/**
 * 测试 API 连接
 */
export async function testApiConnection(
  provider: string,
  apiKey: string
): Promise<boolean> {
  try {
    if (provider === 'deepseek') {
      const response = await fetch(
        `${DEEPSEEK_API_V1_BASE_URL}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: '',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1,
          }),
        }
      );
      return response.ok;
    }
    if (provider === 'openai') {
      const response = await fetch(
        `${OPENAI_API_V1_BASE_URL}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: '',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1,
          }),
        }
      );
      return response.ok;
    }
    if (provider === 'anthropic') {
      const response = await fetch(`${ANTHROPIC_API_V1_BASE_URL}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: '', // 连通测试仅验证 key 有效性（400 亦视为有效），不硬编码模型名
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      return response.ok || response.status === 400;
    }
    return true;
  } catch (err) {
    // @ignore-catch — 连通性测试请求失败时返回 false
    return false;
  }
}

/**
 * 使用给定的 readline 接口提问（不创建新接口）
 */
export function askQuestion(
  query: string,
  rl: import('readline').Interface
): Promise<string> {
  return new Promise((resolve) => {
    rl.question(query, (answer) => {
      resolve(answer.trim());
    });
  });
}

/**
 * 检测现有 AI 配置（对标 OpenClaw/Hermes "Press Enter to keep" 模式）
 */
export function detectExistingConfig(): {
  provider: string | null;
  apiKeyConfigured: boolean;
  apiKeyMasked: string;
  soulCustomized: boolean;
  userCustomized: boolean;
} {
  let provider: string | null = null;
  let apiKeyConfigured = false;
  let apiKeyMasked = '';

  try {
    const config = getConfig();
    const ai = (config as Record<string, unknown>).ai as
      | Record<string, unknown>
      | undefined;
    if (ai) {
      provider = (ai.provider as string) || null;
      if (provider) {
        const providerConfig = ai[provider] as
          | Record<string, unknown>
          | undefined;
        const key = (providerConfig?.apiKey as string) || '';
        if (key) {
          apiKeyConfigured = true;
          apiKeyMasked =
            key.length > 8
              ? `${key.substring(0, 4)}...${key.substring(key.length - 4)}`
              : '****';
        }
      }
    }
  } catch (err) {
    // @ignore-catch — 读取现有 AI 配置失败时忽略并回退环境变量检测
    // 忽略
  }

  if (!apiKeyConfigured) {
    const envProviders = detectUnifiedProviders();
    if (envProviders.length > 0) {
      apiKeyConfigured = true;
      apiKeyMasked = '**** (from .env)';
      provider = envProviders[0].name;
    }
  }

  let soulCustomized = false;
  let userCustomized = false;
  try {
    const soulContent = readSoulMd();
    const defaultSoulText = '# SOUL.md';
    if (soulContent && soulContent.length > defaultSoulText.length + 100) {
      soulCustomized = true;
    }
  } catch (err) {
    // @ignore-catch — 读取 SOUL.md 失败时保持未定制状态
    // 忽略
  }
  try {
    const userContent = readUserMd();
    const defaultUserText = '# USER.md';
    if (userContent && userContent.length > defaultUserText.length + 50) {
      userCustomized = true;
    }
  } catch (err) {
    // @ignore-catch — 读取 USER.md 失败时保持未定制状态
    // 忽略
  }

  return {
    provider,
    apiKeyConfigured,
    apiKeyMasked,
    soulCustomized,
    userCustomized,
  };
}

/**
 * 打印「本机已检测到的本地模型服务」（G1，2026-11-14）
 *
 * 本地条目排在云端供应商之前（序号从 1 起），调用方用返回数组做序号映射。
 * 探测只读、超时即视为不可用，不阻塞引导。
 */
export async function printLocalServiceOptions(): Promise<
  DetectedLocalService[]
> {
  const services = await detectLocalModelServices();
  for (let i = 0; i < services.length; i++) {
    const s = services[i];
    console.log(
      `  ${i + 1}. ${s.displayName} · 本地已检测到（${s.models.length} 个模型，无需 API Key）`
    );
    const preview = s.models.slice(0, 3).join(', ');
    const more = s.models.length > 3 ? ' …' : '';
    console.log(`     └ 模型: ${preview}${more}`);
    console.log('');
  }
  return services;
}

/**
 * 本地服务一键接入（免 Key）：注册 provider + 同步真实模型到 model_registry
 */
export async function activateLocalService(
  service: DetectedLocalService
): Promise<void> {
  console.log(`\n  ⏳ 正在接入 ${service.displayName}...`);
  const ok = await ensureLocalModelProviderRegistered(service);
  if (!ok) {
    console.log('  ⚠️ 本地服务接入失败，请确认服务仍在运行后重试。');
    console.log('  稍后可运行 /onboard model 重新配置\n');
    return;
  }
  if (service.providerType === 'ollama') {
    setConfigValue('ai.provider', 'ollama');
  }
  console.log(
    `  ✅ 已接入 ${service.displayName}（${service.models.length} 个模型，无需 API Key）`
  );
  console.log('  💡 可在「模型管理 → 任务分工」中指定具体模型\n');
  showHintIfNeeded(
    OnboardHintKey.FIRST_SETUP_COMPLETE,
    HINT_SOUL_CUSTOMIZATION
  );
}

/**
 * 分段独立重配：仅 AI 模型与密钥（1 步）
 */
export async function runModelSection(
  rl: import('readline').Interface,
  cwd: string,
  step: number,
  total: number
): Promise<string[]> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  步骤 ${step}/${total}: 选择 AI 模型`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  const recommended = resolveRecommendedProvider();
  const recName = recommended ? PROVIDER_INFO[recommended]?.name : '';
  if (recName) {
    console.log(`  Liri 需要 AI 模型来回答问题。${recName} 推荐首选：`);
    if (PROVIDER_INFO[recommended]?.hasFreeTier) {
      console.log('  ✅ 提供免费额度，无需付费即可开始使用');
    }
  } else {
    console.log('  Liri 需要 AI 模型来回答问题。请选择一家 AI 服务商：');
  }
  console.log('');

  // G1：本机已在跑的本地模型服务优先展示（免 Key、开箱即用）
  const localServices = await printLocalServiceOptions();
  const localCount = localServices.length;

  const providerKeys = Object.keys(PROVIDER_INFO);
  for (let i = 0; i < providerKeys.length; i++) {
    const key = providerKeys[i];
    const info = PROVIDER_INFO[key];
    const isRecommended = recommended !== '' && key === recommended;
    const badge = isRecommended ? ' ★推荐' : '';
    const freeTag = info.hasFreeTier ? ' ✅ 免费额度' : '';
    console.log(`  ${localCount + i + 1}. ${info.name}${badge}${freeTag}`);
    console.log(`     ├ 价格: ${info.price}`);
    if (info.freeQuota) {
      console.log(`     ├ 免费: ${info.freeQuota}`);
    }
    console.log(`     └ 申请: ${info.signupUrl}`);
    console.log('');
  }
  console.log('  s. 跳过 — 暂不配置，进入离线模式');
  console.log('');

  const maxChoice = localCount + providerKeys.length;
  const providerChoice = await askQuestion(
    `  请选择 (1-${maxChoice}, 默认 1): `,
    rl
  );

  if (providerChoice.toLowerCase() === 'exit') {
    console.log('\n  已退出向导。\n');
    return [];
  }

  const isSkip =
    providerChoice.toLowerCase() === 'skip' ||
    providerChoice.toLowerCase() === 's';

  if (isSkip) {
    console.log('\n  ⏭️ 已跳过 AI 配置，将进入离线模式。');
    console.log('  稍后可通过 /onboard 重新配置。\n');
    return [];
  }

  // 直接回车 = 采用第 1 项（本地优先；无本地时回落首个云端供应商）
  if (providerChoice === '' && localCount > 0) {
    await activateLocalService(localServices[0]);
    return [];
  }

  const choiceIdx = parseInt(providerChoice, 10);

  // 本地服务：一键接入后直接返回（无需 API Key）
  if (!Number.isNaN(choiceIdx) && choiceIdx >= 1 && choiceIdx <= localCount) {
    await activateLocalService(localServices[choiceIdx - 1]);
    return [];
  }

  let selectedProvider = providerKeys[0];

  if (!Number.isNaN(choiceIdx)) {
    const idx = choiceIdx - localCount - 1;
    if (idx >= 0 && idx < providerKeys.length) {
      selectedProvider = providerKeys[idx];
    }
  }

  const info = PROVIDER_INFO[selectedProvider];
  console.log(`\n  ✅ 已选择 ${info.name} 作为 AI 提供商`);
  console.log(`  🔗 注册链接: ${info.signupUrl}`);
  console.log('  📋 请访问注册链接获取 API Key（免费额度无需付费）');
  console.log('');

  const apiKey = await askQuestion(
    '  请输入 API Key（或输入 skip 跳过）: ',
    rl
  );

  if (apiKey.toLowerCase() === 'exit') {
    console.log('\n  已退出向导。\n');
    return [];
  }

  if (apiKey.toLowerCase() === 'skip' || apiKey.toLowerCase() === 's') {
    console.log('\n  ⚠️ 跳过 API Key 设置，进入离线模式');
    console.log('  随时可以重新运行 /onboard model 配置\n');
    return [];
  }

  if (!apiKey || apiKey.trim().length === 0) {
    console.log('\n  ⚠️ API Key 不能为空，已跳过');
    console.log('  随时可以重新运行 /onboard model 配置\n');
    return [];
  }

  const envKey = PROVIDER_INFO[selectedProvider].envKey;

  writeKeyToEnv(envKey, apiKey);

  configManager.setEnv(envKey, apiKey);
  setConfigValue('ai.provider', selectedProvider);
  setConfigValue(`ai.${selectedProvider}.apiKey`, apiKey);

  console.log('\n  ⏳ 正在验证 API Key 连接...');
  console.log('');
  try {
    const isValid = await testApiConnection(selectedProvider, apiKey);
    if (isValid) {
      console.log('  ✅ 连接验证成功！');
    } else {
      console.log('  ⚠️ 连接验证失败。');
      console.log('     API Key 已保存，稍后可能生效。');
    }
    console.log('');
  } catch (err) {
    console.log('  ⚠️ 无法验证连接（网络错误）。');
    console.log('     API Key 已保存，稍后可能生效。');
    console.log('');
  }

  console.log('  ✅ AI 模型配置完成！');
  console.log('');
  showHintIfNeeded(
    OnboardHintKey.FIRST_SETUP_COMPLETE,
    HINT_SOUL_CUSTOMIZATION
  );

  return [];
}

/**
 * 分段独立重配：仅 SOUL/USER 身份与人格设置
 */

export async function runChannelSection(
  rl: import('readline').Interface,
  cwd: string
): Promise<string[]> {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  配置消息通道');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
  console.log('  Liri 支持连接 QQ/Telegram 等消息平台，');
  console.log('  让您在这些平台上与 AI 对话。');
  console.log('');

  const wantChannel = await askQuestion('  是否要配置消息通道？(y/N): ', rl);

  if (
    wantChannel.toLowerCase() !== 'y' &&
    wantChannel.toLowerCase() !== 'yes'
  ) {
    console.log('\n  已跳过。\n');
    return [];
  }

  const channelKeys = Object.keys(CHANNEL_INFO);

  console.log('');
  for (let i = 0; i < channelKeys.length; i++) {
    const key = channelKeys[i];
    const info = CHANNEL_INFO[key];
    console.log(`  ${i + 1}. ${info.name}`);
    console.log(`     申请: ${info.signupUrl}`);
    console.log('');
  }
  console.log('  s. 跳过');
  console.log('');

  const channelChoice = await askQuestion(
    `  请选择要配置的通道 (1-${channelKeys.length}): `,
    rl
  );

  if (
    channelChoice.toLowerCase() !== 'skip' &&
    channelChoice.toLowerCase() !== 's' &&
    channelChoice !== ''
  ) {
    const idx = parseInt(channelChoice, 10) - 1;
    if (idx >= 0 && idx < channelKeys.length) {
      const selectedKey = channelKeys[idx];
      const info = CHANNEL_INFO[selectedKey];

      console.log(`\n  ✅ 已选择: ${info.name}`);
      console.log(`  🔗 申请地址: ${info.signupUrl}`);
      console.log('');

      const envValues: Record<string, string> = {};

      for (const envVar of info.envVars) {
        const value = await askQuestion(`  请输入 ${envVar.label}: `, rl);
        if (
          value &&
          value.toLowerCase() !== 'skip' &&
          value.toLowerCase() !== 'exit'
        ) {
          envValues[envVar.key] = value;
        }
      }

      if (Object.keys(envValues).length > 0) {
        console.log('');
        console.log('  ⏳ 正在保存通道配置...');

        let allWritten = true;
        for (const [key, value] of Object.entries(envValues)) {
          const written = writeKeyToEnv(key, value);
          if (!written) {
            allWritten = false;
            console.log(`  ⚠️ ${key} 写入 .env 失败`);
          }
        }

        if (allWritten) {
          console.log(`  ✅ ${info.name} 配置已保存`);
        }

        try {
          const { channelBootstrapper } =
            await import('@modules/channels/bootstrap/ChannelBootstrapper');
          const factory = channelBootstrapper.getPluginFactory(
            info.channelType
          );
          if (factory) {
            const plugin = factory();
            if (plugin) {
              const connectConfig: Record<string, string> = {};
              for (const envVar of info.envVars) {
                connectConfig[
                  envVar.key.replace(/^[A-Z_]+_/, '').toLowerCase()
                ] = envValues[envVar.key];
              }
              await plugin.lifecycle.connect(connectConfig);
              const { channelRegistry } = await import('@modules/channels');
              channelRegistry.register(plugin);
              console.log(`  ✅ ${info.name} 已连接！`);
              console.log('  💡 输入 /channel list 查看通道状态');
            }
          }
        } catch (err) {
          console.log(
            '  ⚠️ 重启后自动连接（或运行 /channel connect 手动连接）'
          );
        }
      }
    }
  }

  showHintIfNeeded(OnboardHintKey.CHANNEL_SETUP, HINT_CHANNEL_SETUP);

  console.log('');
  console.log('  ✅ 消息通道配置完成！');
  console.log('');
  return [];
}
