/**
 * Issue #1581：TTSTool 语速校验必须拒绝 speed=0/NaN，
 * 不得把 0 静默改成默认 1.0，也不得让 NaN 绕过范围校验。
 */
import { describe, it, expect } from 'bun:test';
import { createTTSTool } from '../../../packages/tool-media/src/tool-media/TTSTool';
import voiceService from '@openliri/service/services/voice';
import { configManager } from '@openliri/infra/config';

type SpeakFn = typeof voiceService.speak;
type GetGlobalConfigFn = typeof configManager.getGlobalConfig;

interface SpeakOptionsLike {
  speed?: number;
}

async function withStubbedVoice(
  run: (speeds: number[]) => Promise<void>
): Promise<void> {
  const originalSpeak = voiceService.speak;
  const originalGetGlobalConfig = configManager.getGlobalConfig;
  const originalGlobal = originalGetGlobalConfig.call(configManager);
  const speeds: number[] = [];

  (voiceService as unknown as { speak: SpeakFn }).speak = (async (
    options: SpeakOptionsLike
  ) => {
    speeds.push(Number(options.speed));
  }) as unknown as SpeakFn;
  (
    configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
  ).getGlobalConfig = (() => ({
    ...originalGlobal,
    voiceEnabled: true,
  })) as unknown as GetGlobalConfigFn;
  try {
    await run(speeds);
  } finally {
    (voiceService as unknown as { speak: SpeakFn }).speak = originalSpeak;
    (
      configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
    ).getGlobalConfig = originalGetGlobalConfig;
  }
}

describe('TTSTool 语速校验（Issue #1581）', () => {
  it('speed=0 被拒绝且不调用 speak', async () => {
    await withStubbedVoice(async (speeds) => {
      const r = await createTTSTool().execute(
        { action: 'speak', text: 'hello', speed: 0 },
        {} as never
      );
      expect(r.success).toBe(false);
      expect(r.failureKind).toBe('tool_error');
      expect(String(r.error)).toContain('speed must be between 0.5 and 2.0');
      expect(speeds).toHaveLength(0);
    });
  });

  it('speed=NaN 被拒绝且不调用 speak', async () => {
    await withStubbedVoice(async (speeds) => {
      const r = await createTTSTool().execute(
        { action: 'speak', text: 'hello', speed: Number.NaN },
        {} as never
      );
      expect(r.success).toBe(false);
      expect(r.failureKind).toBe('tool_error');
      expect(String(r.error)).toContain('speed must be between 0.5 and 2.0');
      expect(speeds).toHaveLength(0);
    });
  });

  it('负向对照：合法语速 1.5 与缺省 1.0 正常调用 speak', async () => {
    await withStubbedVoice(async (speeds) => {
      const r1 = await createTTSTool().execute(
        { action: 'speak', text: 'hello', speed: 1.5 },
        {} as never
      );
      expect(r1.success).toBe(true);
      expect(speeds).toEqual([1.5]);

      const r2 = await createTTSTool().execute(
        { action: 'speak', text: 'hello' },
        {} as never
      );
      expect(r2.success).toBe(true);
      expect(speeds).toEqual([1.5, 1]);
    });
  });
});
