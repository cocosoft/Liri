/**
 * STT Provider 幂等初始化（G3，2026-12-16）
 *
 * 工具链路在调用识别前确保默认 STT Provider 已注册：
 * - 只在当前没有任何 Provider 时注册默认本地 Provider（不隐式启用云端）；
 * - 注册并发单飞，重复调用不会叠加 Provider；
 * - 失败不抛，由调用方按 `ready=false` 给出明确失败与补救提示。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getRuntimeConfig } from '@openliri/infra/config';
import { STTRegistry } from './sttRegistry';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('services:voice:sttBootstrap');

export interface STTReadiness {
  ready: boolean;
  missing: string[];
}

/** 云端 STT 显式开关（G11）：默认 false，只有显式开启才允许注册/升级云端 provider */
export function isCloudSttExplicitlyEnabled(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot()
): boolean {
  const value = env.LIRI_ALLOW_CLOUD_STT;
  return value === 'true' || value === '1';
}

let registerInFlight: Promise<void> | null = null;

export async function ensureSTTProvidersReady(): Promise<STTReadiness> {
  if (STTRegistry.getAllProviders().length === 0) {
    if (!registerInFlight) {
      // issue #2054：传递显式云端 STT 开关与 API Key，避免云端配置被忽略
      const allowCloudSTT = isCloudSttExplicitlyEnabled();
      const apiKey = getRuntimeConfig<string>('ai.openai.apiKey') || undefined;
      registerInFlight = STTRegistry.registerDefaults({
        apiKey,
        allowCloudSTT,
      })
        .catch((error) => {
          void handleError(error, {
            module: 'services:voice:sttBootstrap',
            action: 'registerDefaults',
          });
        })
        .finally(() => {
          registerInFlight = null;
        });
    }
    await registerInFlight;
  }

  let available = false;
  try {
    available = await STTRegistry.hasAvailableProvider();
  } catch (error) {
    logger.warn('STT Provider 可用性探测失败', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const readiness: STTReadiness = {
    ready: available,
    missing: available ? [] : ['faster_whisper'],
  };
  if (!available) {
    logger.warn('STT Provider 未就绪', { missing: readiness.missing });
  }
  return readiness;
}
