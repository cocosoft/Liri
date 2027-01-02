import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';
/**
 * TTS 云端隐私门（P1-10）
 * 默认不自动注册云端 TTS；显式开启 LIRI_ALLOW_CLOUD_TTS=true/1 后才允许。
 */
export function isCloudTtsExplicitlyEnabled(
  env: NodeJS.ProcessEnv = readUtilEnvSnapshot()
): boolean {
  const value = env.LIRI_ALLOW_CLOUD_TTS;
  return value === 'true' || value === '1';
}
