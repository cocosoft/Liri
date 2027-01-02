import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';
/** 把 Liri 已配置的模型 Provider API Key 映射为 DSH 识别的环境变量（供嵌入 DSH 子进程使用）。 */

export interface DshProviderConfigLike {
  apiKey?: string;
}

export interface DshProviderEnvMapping {
  envName: string;
  providerIds: readonly string[];
}

/** 常见 Provider → DSH/pi-ai 环境变量名映射（只注入未在现有 env 中设置的变量）。 */
export const DSH_PROVIDER_ENV_MAPPINGS: readonly DshProviderEnvMapping[] = [
  {
    envName: 'DEEPSEEK_API_KEY',
    providerIds: ['deepseek', 'deepseek-official'],
  },
  { envName: 'OPENAI_API_KEY', providerIds: ['openai'] },
  { envName: 'ANTHROPIC_API_KEY', providerIds: ['anthropic'] },
  { envName: 'GEMINI_API_KEY', providerIds: ['google', 'gemini'] },
  {
    envName: 'MOONSHOT_API_KEY',
    providerIds: ['moonshot', 'moonshotai', 'kimi'],
  },
  { envName: 'XAI_API_KEY', providerIds: ['xai', 'grok'] },
  { envName: 'SILICONFLOW_API_KEY', providerIds: ['siliconflow'] },
  { envName: 'AZURE_OPENAI_API_KEY', providerIds: ['azure'] },
  {
    envName: 'GOOGLE_CLOUD_API_KEY',
    providerIds: ['vertex', 'google-vertex'],
  },
  {
    envName: 'AWS_BEARER_TOKEN_BEDROCK',
    providerIds: ['bedrock', 'amazon-bedrock'],
  },
];

export function findDshProviderEnvName(providerId: string): string | undefined {
  const normalized = providerId.trim().toLowerCase();
  for (const mapping of DSH_PROVIDER_ENV_MAPPINGS) {
    if (mapping.providerIds.includes(normalized)) return mapping.envName;
  }
  return undefined;
}

export function collectDshProviderEnv(
  lookup: (providerId: string) => DshProviderConfigLike | undefined,
  existingEnv: NodeJS.ProcessEnv = readUtilEnvSnapshot()
): Record<string, string> {
  const injected: Record<string, string> = {};
  for (const mapping of DSH_PROVIDER_ENV_MAPPINGS) {
    if (existingEnv[mapping.envName]?.trim()) continue;
    for (const providerId of mapping.providerIds) {
      let config: DshProviderConfigLike | undefined;
      try {
        config = lookup(providerId);
      } catch {
        continue;
      }
      const apiKey = config?.apiKey?.trim();
      if (apiKey) {
        injected[mapping.envName] = apiKey;
        break;
      }
    }
  }
  return injected;
}
